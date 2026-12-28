import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { POSTGRES_BASE_IMAGE } from '../../scripts/backup/constants.mjs';
import { startContainer } from '../../scripts/backup/test/containers.mjs';

// Support for the tests of AC-16 (AGE-2098): a container with two clusters of PostgreSQL 17, the commands
// of docs/ops.md taken from its text, and the site as it was before the accounting of picture calls.
const REPO = process.cwd();

type Result = { status: number; stdout: string; stderr: string };
export const run = (
  file: string,
  args: string[],
  { env = process.env, input = '', cwd = REPO }: { env?: object; input?: string; cwd?: string } = {}
) =>
  new Promise<Result>((resolve) => {
    const child = execFile(
      file,
      args,
      { env: env as NodeJS.ProcessEnv, cwd, maxBuffer: 64 * 1024 * 1024, timeout: 90_000 },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
          stdout,
          stderr,
        })
    );
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);
  });

const OPS = readFileSync(join(REPO, 'docs/ops.md'), 'utf8');
/** One shell block of docs/ops.md, by its first line. */
export function opsBlock(firstLine: string) {
  const parts = OPS.split(`\`\`\`sh\n${firstLine}`);
  if (parts.length !== 2)
    throw new Error(`docs/ops.md has ${parts.length - 1} blocks: ${firstLine}`);
  return firstLine + parts[1].split('\n```')[0];
}
const COMMANDS = ["IMAGE='postgres:17-alpine@", '# paid AI commands\n', '# picture call commands\n']
  .map(opsBlock)
  .join('\n');
const RESTORE = opsBlock('pg_run -v "$BACKUP_DIR:/backup:ro"');

/** `main` is the cluster of the image, `other` a second one with another system identifier. */
export type Cluster = 'main' | 'other';
export type Database = { cluster: Cluster; name: string };
/** Whether the site connects as the owner of the database, as in Production, or as a role of its own. */
export type SiteRole = 'owner' | 'site';

const migrations = () => {
  const folder = join(REPO, 'prisma/migrations');
  return readdirSync(folder)
    .filter((name) => /^\d{14}_/.test(name))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(folder, name, 'migration.sql'), 'utf8') }));
};
export const PICTURE_MIGRATION = '20261225230000_add_picture_budget';

export async function startServer() {
  const password = randomBytes(16).toString('hex');
  const { id, remove } = startContainer(
    `clickmoji-paid-ai-test-${randomUUID()}`,
    [
      ...['-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', '-p', '127.0.0.1::5433'],
      ...[
        POSTGRES_BASE_IMAGE,
        '-c',
        'fsync=off',
        '-c',
        'max_connections=300',
        '-c',
        'timezone=UTC',
      ],
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: password } }
  );
  const docker = async (args: string[], input?: string) => {
    const result = await run('docker', args, { input });
    if (result.status !== 0) throw new Error(`docker ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const inside = (script: string, input?: string) =>
    docker(['exec', '-i', '-u', 'postgres', id, 'sh', '-c', script], input);
  const OTHER = '/var/lib/postgresql/other';
  const PORT: Record<Cluster, number> = { main: 5432, other: 5433 };
  const DATA: Record<Cluster, string> = { main: '$PGDATA', other: OTHER };

  try {
    for (let left = 240; ; left -= 1) {
      // Over TCP: the server that the image starts for its own set-up listens on the socket only.
      const ready = await run('docker', ['exec', id, 'pg_isready', '-q', '-h', '127.0.0.1']);
      if (ready.status === 0) break;
      if (left === 0) throw new Error('the server did not start');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await inside(
      `umask 077; cat > /tmp/pw; initdb -D ${OTHER} -U postgres --pwfile=/tmp/pw -A scram-sha-256 >/dev/null
       echo 'host all all all scram-sha-256' >> ${OTHER}/pg_hba.conf; rm /tmp/pw`,
      password
    );
    const tls = mkdtempSync(join(tmpdir(), 'clickmoji-tls-'));
    try {
      execFileSync(
        'openssl',
        [
          ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=test'],
          ...['-keyout', join(tls, 'server.key'), '-out', join(tls, 'server.crt')],
        ],
        { stdio: 'ignore' }
      );
      for (const name of readdirSync(tls)) {
        await inside(
          `umask 077; cat > /tmp/${name}; cp /tmp/${name} "$PGDATA"; mv /tmp/${name} ${OTHER}`,
          readFileSync(join(tls, name), 'utf8')
        );
      }
    } finally {
      rmSync(tls, { recursive: true });
    }
    const control = (action: string) =>
      inside(
        `pg_ctl -D ${OTHER} -w -m fast -l /tmp/other.log ${action} -o "-p 5433 -c listen_addresses=* -c ssl=on -c fsync=off -c max_connections=300 -c timezone=UTC" >/dev/null`
      );
    await control('start');

    const host = await docker([
      ...['inspect', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}', id],
    ]);
    const published = async (port: number) =>
      Number((await docker(['port', id, `${port}/tcp`])).split(':').pop());
    const ports = { main: await published(5432), other: await published(5433) };

    const address = (
      at: string,
      port: number,
      { name }: Database,
      user: string,
      tlsMode: string
    ) => {
      const url = new URL(`postgresql://${at}:${port}/${name}?sslmode=${tlsMode}`);
      url.username = user;
      url.password = password;
      return url.href;
    };
    /** From this computer, as the site and the tests connect. */
    const urlOf = (database: Database, user = 'owner') =>
      address('127.0.0.1', ports[database.cluster], database, user, 'disable');
    /** From a sibling container (pg_run or backup), with TLS as in docs/ops.md. */
    const commandUrl = (database: Database, user = 'owner') =>
      address(host, PORT[database.cluster], database, user, 'require');

    /** One connection of its own, as a superuser. Several statements give the rows of the last one. */
    async function sql<T = Record<string, unknown>>(
      database: Database,
      text: string,
      user = 'postgres'
    ): Promise<T[]> {
      const client = new Client({ connectionString: urlOf(database, user) });
      await client.connect();
      try {
        const result = (await client.query(text)) as unknown as { rows: T[] } | { rows: T[] }[];
        return Array.isArray(result) ? result[result.length - 1].rows : result.rows;
      } finally {
        await client.end();
      }
    }
    for (const cluster of ['main', 'other'] as const) {
      if (cluster === 'main') {
        await sql({ cluster, name: 'postgres' }, 'ALTER SYSTEM SET ssl = on');
        await sql({ cluster, name: 'postgres' }, 'SELECT pg_reload_conf()');
      }
      await sql(
        { cluster, name: 'postgres' },
        `CREATE ROLE owner LOGIN CREATEROLE PASSWORD '${password}'`
      );
      // The provider gives the site a role of its own through the owner, who is no superuser.
      await sql(
        { cluster, name: 'postgres' },
        `SET ROLE owner; CREATE ROLE site LOGIN PASSWORD '${password}'`
      );
    }

    let made = 0;
    async function create(cluster: Cluster, template?: Database): Promise<Database> {
      const database = { cluster, name: `clickmoji_${(made += 1)}_test` };
      await sql(
        { cluster, name: 'postgres' },
        `CREATE DATABASE ${database.name} OWNER owner ${template ? `TEMPLATE ${template.name}` : ''}`
      );
      return database;
    }
    /** The migrations with these names, by the owner, as `migrate deploy` runs them. */
    const migrate = (database: Database, wanted: (name: string) => boolean = () => true) =>
      inside(
        `PGPASSWORD=${password} psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p ${PORT[database.cluster]} -U owner -d ${database.name} -f - >/dev/null`,
        [
          ...migrations()
            .filter(({ name }) => wanted(name))
            .map((migration) => migration.sql),
          // The journal of Prisma, which the backup looks at.
          `CREATE TABLE IF NOT EXISTS _prisma_migrations (
             id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz,
             migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz,
             started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);
           INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count)
           VALUES ('1', 'x', now(), '${migrations().at(-1)!.name}', 1) ON CONFLICT DO NOTHING`,
        ].join('\n;\n')
      );
    /** What the site needs in every other table when it does not connect as the owner. */
    const grantSite = (database: Database, tables = 'ALL TABLES IN SCHEMA public') =>
      sql(database, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables} TO site`, 'owner');

    /** The commands of docs/ops.md as they are written there. */
    const command = (
      text: string,
      database: Database,
      { role = 'owner', env = {} }: { role?: string | null; env?: Record<string, string> } = {}
    ) =>
      run('/bin/bash', ['-c', `${COMMANDS}\n${text}`], {
        env: {
          PATH: process.env.PATH,
          HOME: homedir(),
          OWNER_URL: commandUrl(database),
          ...(role === null ? {} : { RUNTIME_ROLE: role }),
          ...env,
        },
      });
    /** The copy goes into a new database, by the command of docs/ops.md for a copy without encryption. */
    async function restore(cluster: Cluster, folder: string, file: string) {
      const database = await create(cluster);
      const result = await command(`load_libpq_env "$OWNER_URL" && ${RESTORE}`, database, {
        env: { BACKUP_DIR: folder, BACKUP_FILE: file },
      });
      if (result.status !== 0) throw new Error(`pg_restore: ${result.stderr}`);
      return database;
    }

    return {
      ...{ urlOf, commandUrl, sql, create, migrate, grantSite, command, restore, remove },
      restartOther: () => control('restart'),
      dataOf: (cluster: Cluster) => DATA[cluster],
    };
  } catch (error) {
    remove();
    throw error;
  }
}
export type PaidAiServer = Awaited<ReturnType<typeof startServer>>;

/** `master` before the accounting of picture calls (PR C of AGE-2098). */
const EARLIER_COMMIT = 'f5eb2b3a546ecb891fd76059bcfb725ca49044d2';
const SOURCE = /\.(?:ts|tsx|mts)$/;

/**
 * The earlier code out of the history of git. `program` is as it was, for its commands. `site` is the same
 * `src`, except that `@/` becomes its own path: the test runner has one meaning of `@/`, the present site.
 * The folder is in one that git ignores and is inside the project, so that the packages are found.
 */
export async function earlierSite() {
  const root = join(REPO, 'test-results', `earlier-${randomUUID()}`);
  const [program, site] = [join(root, 'program'), join(root, 'site')];
  mkdirSync(program, { recursive: true });
  const archive = join(root, 'source.tar');
  const wanted = ['src', 'scripts', 'package.json', 'tsconfig.json'];
  for (const [file, args] of [
    ['git', ['archive', '-o', archive, EARLIER_COMMIT, ...wanted]],
    ['tar', ['-xf', archive, '-C', program]],
  ] as const) {
    const result = await run(file, [...args]);
    if (result.status !== 0) throw new Error(`${file}: ${result.stderr}`);
  }
  cpSync(join(program, 'src'), join(site, 'src'), { recursive: true });
  for (const entry of readdirSync(site, { recursive: true }) as string[]) {
    const file = join(site, entry);
    if (!SOURCE.test(entry) || !statSync(file).isFile()) continue;
    const text = readFileSync(file, 'utf8');
    const own = text.replaceAll(/(['"])@\//g, `$1${site}/src/`);
    if (own !== text) writeFileSync(file, own);
  }
  return { program, site, remove: () => rmSync(root, { recursive: true, force: true }) };
}

type ClientHolder = { client?: { $disconnect(): Promise<void> } };
const holder = new AsyncLocalStorage<ClientHolder>();
/**
 * `src/lib/prisma.ts` keeps its client in `globalThis.prisma`. Here each running site has its own, so
 * sites of two versions and of several databases work side by side.
 */
export function separateClients() {
  Object.defineProperty(globalThis, 'prisma', {
    configurable: true,
    get: () => holder.getStore()?.client,
    set: (client: ClientHolder['client']) => {
      const own = holder.getStore();
      if (own) own.client = client;
    },
  });
  return () => Reflect.deleteProperty(globalThis, 'prisma');
}
export const withClient = <T>(own: ClientHolder, work: () => Promise<T>) => holder.run(own, work);

/** A Google on this computer for the programs that run outside of the test. It counts what it gets. */
export async function googleServer(text: string) {
  let asked = 0;
  const server = createServer((request: IncomingMessage, response) => {
    asked += 1;
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked: () => asked,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
