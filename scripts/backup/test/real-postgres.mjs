// A disposable PostgreSQL 17 container with every real migration of the project, for the tests that need
// real pg_dump, pg_restore and triggers. Used only with CLICKMOJI_BACKUP_INTEGRATION=1. The rows are
// invented and the password is made at runtime.
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { POSTGRES_BASE_IMAGE, REPO_ROOT } from '../constants.mjs';
import { buildImageArgs } from '../docker.mjs';
import { startContainer } from './containers.mjs';

export const dockerUp =
  process.env.CLICKMOJI_BACKUP_INTEGRATION === '1' &&
  spawnSync('docker', ['version', '--format', '{{.Server.Version}}']).status === 0;
export const SKIP = !dockerUp && 'set CLICKMOJI_BACKUP_INTEGRATION=1 and start Docker';

// { status, stdout, stderr } of a program, without blocking the other cases.
export const execute = (file, args, { input = '', env = process.env } = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({ status: error ? (error.code ?? error.signal) : 0, stdout, stderr })
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });

const MIGRATIONS = path.join(REPO_ROOT, 'prisma', 'migrations');

// `bin` is for the test of the removal (containers.test.mjs). `name` in the result is the full id.
export async function startPostgres({ migrated = 'app', bin = 'docker' } = {}) {
  const label = `clickmoji-backup-itest-${crypto.randomBytes(4).toString('hex')}`;
  const password = crypto.randomBytes(16).toString('hex');
  const docker = async (args, options) => {
    const result = await execute(bin, args, options);
    if (result.status !== 0) throw new Error(`docker ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };
  // Never throws: the caller looks at the status. -1 is one transaction.
  const attempt = (sql, database = migrated, ...args) =>
    execute(
      bin,
      ['exec', '-i', name, 'psql', '-X', '-q', '-A', '-t', '-U', 'postgres', '-d', database].concat(
        ['-v', 'ON_ERROR_STOP=1', ...args]
      ),
      { input: sql }
    );
  const psql = async (sql, database, ...args) => {
    const result = await attempt(sql, database, ...args);
    if (result.status !== 0) throw new Error(`psql: ${result.stderr}`);
    return result.stdout.trim();
  };
  await docker(buildImageArgs());
  const { id: name, remove } = startContainer(
    label,
    [
      ...['-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', POSTGRES_BASE_IMAGE],
      ...['-c', 'fsync=off', '-c', 'max_connections=200'],
    ],
    { bin, env: { ...process.env, POSTGRES_PASSWORD: password } }
  );
  try {
    const port = (await docker(['port', name, '5432/tcp'])).split(':').pop();
    // Over TCP: the server that the image starts for its own set-up listens on the socket only.
    for (let left = 120; ; left -= 1) {
      const ready = await execute(bin, ['exec', name, 'pg_isready', '-h', '127.0.0.1']);
      if (ready.status === 0) break;
      if (left === 0) throw new Error('the server did not start');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const names = readdirSync(MIGRATIONS)
      .filter((entry) => /^\d{14}_/.test(entry))
      .sort();
    await psql(`CREATE DATABASE ${migrated}`, 'postgres');
    await psql(
      names
        .map((entry) => readFileSync(path.join(MIGRATIONS, entry, 'migration.sql'), 'utf8'))
        .join('\n;\n')
    );
    await psql(`
      CREATE TABLE _prisma_migrations (
        id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz,
        migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz,
        started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);
      INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count)
      VALUES ('1', 'x', now(), '${names.at(-1)}', 1);`);
    const urlOf = (database = migrated) =>
      `postgresql://postgres:${password}@127.0.0.1:${port}/${database}?sslmode=disable`;
    return { name, password, attempt, psql, urlOf, remove };
  } catch (error) {
    try {
      remove();
    } catch (left) {
      throw new AggregateError([error, left], `${error.message}; ${left.message}`);
    }
    throw error;
  }
}
