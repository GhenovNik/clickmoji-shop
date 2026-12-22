// @vitest-environment node
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { productImageUrl, type ProductPicture } from '@/lib/product-image';

const live = vi.hoisted(() => ({ prisma: undefined as PrismaClient | undefined }));
vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return live.prisma;
  },
}));
vi.mock('@/lib/auth', () => ({ auth: async () => null }));

const repo = process.cwd();
const tsx = join(repo, 'node_modules/.bin/tsx');
const launcher = join(repo, 'scripts/db-target.ts');
const managed = existsSync(launcher);
const password = 'fixture-secret-1896-%!';
const dbName = 'fixture_archive';
const archiveName = 'source.dump';
const run = (
  cwd: string,
  file: string,
  args: string[],
  extra: Record<string, string | undefined> = {},
  input?: string
) =>
  spawnSync(file, args, {
    cwd,
    env: { NODE_ENV: 'test', PATH: process.env.PATH, LC_ALL: 'C', ...extra },
    encoding: 'utf8',
    timeout: 25_000,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });

function ok(result: ReturnType<typeof run>): string {
  if (result.error || result.status !== 0) throw new Error(result.stderr || String(result.error));
  return result.stdout.trim();
}

function cluster(root: string, port: number, tcp = false) {
  const data = join(root, 'data');
  mkdirSync(root, { mode: 0o700 });
  ok(
    run(
      repo,
      'initdb',
      [
        '-D',
        data,
        '-U',
        'fixture',
        '--no-locale',
        '--encoding=UTF8',
        '--auth-local=trust',
        '--auth-host=scram-sha-256',
      ],
      {},
      undefined
    )
  );
  const started = run(repo, 'pg_ctl', [
    '-D',
    data,
    '-l',
    join(root, 'postgres.log'),
    '-o',
    `-k ${root} -p ${port} -c listen_addresses=${tcp ? '127.0.0.1' : "''"}`,
    '-w',
    'start',
  ]);
  if (started.status !== 0)
    throw new Error(started.stderr + readFileSync(join(root, 'postgres.log'), 'utf8'));
  const env = { PGHOST: root, PGPORT: String(port), PGUSER: 'fixture', PGDATABASE: dbName };
  const sql = (query: string) =>
    ok(run(repo, 'psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query], env));
  ok(run(repo, 'createdb', [dbName], { ...env, PGDATABASE: 'postgres' }));
  sql(`ALTER USER fixture PASSWORD '${password}'`);
  const url = new URL(`postgresql://fixture@127.0.0.1:${port}/${dbName}`);
  url.password = encodeURIComponent(password);
  if (!tcp) url.searchParams.set('host', root);
  return {
    env,
    url: url.href,
    sql,
    stop: () => ok(run(repo, 'pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])),
  };
}

const schema = readdirSync(join(repo, 'prisma/migrations'))
  .sort()
  .flatMap((name) => {
    const file = join(repo, 'prisma/migrations', name, 'migration.sql');
    return existsSync(file) ? [readFileSync(file, 'utf8')] : [];
  })
  .join('\n');
const owner = `INSERT INTO users (id,email,"updatedAt") VALUES ('owner','owner@example.invalid',now());`;
const oldData = `
  INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt") VALUES ('old','Old','Old','o',1,now());
  INSERT INTO products (id,name,"nameEn",emoji,"categoryId","updatedAt") VALUES ('old-p','Old product','Old product','o','old',now());
  INSERT INTO lists (id,name,"userId","updatedAt") VALUES ('list','List','owner',now());
  INSERT INTO items (id,"productId","listId","updatedAt") VALUES ('item','old-p','list',now());
  INSERT INTO favorites (id,"productId","userId","updatedAt") VALUES ('fav','old-p','owner',now());
  CREATE TABLE restore_sentinel (value text);
  INSERT INTO restore_sentinel VALUES ('preserved');
`;
const sourceData = `
  INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt") VALUES
    ('a','New','New','n',1,now()),('z','Late','Late','l',2,now());
  INSERT INTO products (id,name,"nameEn",emoji,"categoryId","isGlobal","createdById","updatedAt") VALUES
    ('private','Private','Private','p','a',false,'owner',now()),
    ('public','Public','Public','p','z',true,NULL,now());
`;
const unreferencedData = `
  INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt") VALUES ('obsolete','Obsolete','Obsolete','o',9,now());
  INSERT INTO products (id,name,"nameEn",emoji,"categoryId","updatedAt") VALUES ('obsolete-p','Obsolete product','Obsolete product','o','obsolete',now());
`;
const obsoleteState = `SELECT (SELECT count(*) FROM categories WHERE id='obsolete'),
  (SELECT count(*) FROM products WHERE id='obsolete-p');`;
const preservedReferences = `SELECT (SELECT "productId" FROM items WHERE id='item'),
  (SELECT "productId" FROM favorites WHERE id='fav');`;
const failureTrigger = `
  CREATE SEQUENCE write_witness;
  CREATE FUNCTION refuse_late() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM nextval('write_witness');
    IF NEW.name = 'Public' THEN RAISE EXCEPTION 'late fixture failure'; END IF;
    RETURN NEW;
  END; $$;
  CREATE TRIGGER refuse_late BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION refuse_late();
`;
const targetState = `SELECT (SELECT string_agg(name,',' ORDER BY name) FROM products),
  (SELECT count(*) FROM items), (SELECT count(*) FROM favorites),
  (SELECT value FROM restore_sentinel);`;
const pictureState = `SELECT id, "imageUrl", "imageTextLocale", "localizedImages", "imageUrlEn",
  "isGlobal", "createdById" FROM products ORDER BY id`;
const catalogueWriteWitness = `
  CREATE SEQUENCE catalogue_write_witness;
  CREATE FUNCTION witness_catalogue_write() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM nextval('catalogue_write_witness');
    RETURN NULL;
  END; $$;
  CREATE TRIGGER witness_category_write BEFORE INSERT OR UPDATE OR DELETE ON categories
    FOR EACH STATEMENT EXECUTE FUNCTION witness_catalogue_write();
  CREATE TRIGGER witness_product_write BEFORE INSERT OR UPDATE OR DELETE ON products
    FOR EACH STATEMENT EXECUTE FUNCTION witness_catalogue_write();
`;
const attemptedCatalogueWrite = `SELECT is_called FROM catalogue_write_witness`;

async function anonymousProducts() {
  const { GET } = await import('@/app/api/products/route');
  const response = await GET(new Request('http://fixture.invalid/api/products'));
  expect(response.status).toBe(200);
  return (await response.json()) as ({ id: string; name: string } & ProductPicture)[];
}

const describeLocal = describe.runIf(process.env.AGE_1896_LOCAL_POSTGRES === '1');
describeLocal('AGE-1896 local maintenance', { timeout: 25_000 }, () => {
  let root: string;
  let source: ReturnType<typeof cluster>;
  let backupSource: ReturnType<typeof cluster>;
  let baselineTarget: ReturnType<typeof cluster> | undefined;
  const directories: string[] = [];
  let testPort: number;
  let work: string;
  let dockerPath: string;

  function transfer(cwd: string, command: string, extra: Record<string, string | undefined>) {
    return run(cwd, tsx, [join(repo, 'scripts/db-transfer.ts'), command], extra);
  }

  function restore(cwd: string, file: string[], extra: Record<string, string | undefined>) {
    return run(cwd, tsx, [join(repo, 'scripts/db-restore.ts'), ...file], {
      PATH: dockerPath,
      ARG_LOG: join(cwd, 'argv.log'),
      ...extra,
    });
  }

  function target(old = false) {
    if (!managed) {
      baselineTarget?.stop();
      const pg = cluster(join(root, `baseline-${directories.length}`), testPort + 2, true);
      baselineTarget = pg;
      directories.push('');
      pg.sql(schema + owner + (old ? oldData : ''));
      return {
        env: {
          CLICKMOJI_LOCAL_TARGET: undefined,
          DATABASE_URL: pg.url,
          DB_TRANSFER_TARGET_URL: pg.url,
          BASELINE_PGHOST: pg.env.PGHOST,
          BASELINE_PGPORT: pg.env.PGPORT,
        },
        sql: pg.sql,
        read: async <T>(fn: () => Promise<T>) => {
          live.prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: pg.url }) });
          try {
            return await fn();
          } finally {
            await live.prisma.$disconnect();
          }
        },
      };
    }
    const id = ok(run(repo, tsx, [launcher, 'init']));
    directories.push(join('/tmp', id));
    const env: Record<string, string> = { CLICKMOJI_LOCAL_TARGET: id };
    const sql = (query: string) =>
      ok(run(repo, tsx, [launcher, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query], env));
    sql(schema + owner + (old ? oldData : ''));
    return {
      env,
      sql,
      read: async <T>(fn: () => Promise<T>) => {
        const { withLocalTarget }: typeof import('../../scripts/db-target') = await import(
          pathToFileURL(launcher).href
        );
        return withLocalTarget(
          id,
          async (connection: ConstructorParameters<typeof PrismaPg>[0]) => {
            live.prisma = new PrismaClient({ adapter: new PrismaPg(connection) });
            try {
              return await fn();
            } finally {
              await live.prisma.$disconnect();
            }
          }
        );
      },
    };
  }

  beforeAll(async () => {
    root = mkdtempSync('/tmp/cm1896-');
    work = join(root, 'work');
    mkdirSync(work);
    mkdirSync(join(work, 'backups'));
    const probe = createServer();
    testPort = await new Promise<number>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        if (address && typeof address !== 'string') resolve(address.port);
      });
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    source = cluster(join(root, 'src'), testPort, true);
    backupSource = source;
    source.sql(schema + owner + sourceData);
    ok(run(repo, 'pg_dump', ['-Fc', '-f', join(work, 'backups', archiveName)], source.env));
    const shim = join(root, "bin with 'quotes'");
    mkdirSync(join(shim, 'real'), { recursive: true });
    dockerPath = `${shim}:${process.env.PATH}`;
    for (const tool of ['pg_dump', 'pg_restore', 'pg_ctl', 'pg_controldata', 'psql']) {
      symlinkSync(
        execFileSync('which', [tool], { encoding: 'utf8' }).trim(),
        join(shim, 'real', tool)
      );
    }
    expect(ok(run(repo, join(shim, 'real', 'pg_restore'), ['--version']))).toMatch(
      /^pg_restore \(PostgreSQL\) 17\./
    );
    writeFileSync(
      join(shim, 'pg_dump'),
      `#!/bin/bash
printf 'pg_dump %s\\n' "$*" >> "$ARG_LOG"
exec "\${0%/*}/real/pg_dump" "$@"
`,
      { mode: 0o700 }
    );
    writeFileSync(
      join(shim, 'pg_restore'),
      `#!/bin/bash
bin="\${0%/*}"
printf 'pg_restore %s\\n' "$*" >> "$bin/../work/argv.log"
"$bin/real/pg_restore" "$@" 2> "$bin/../work/restore-child.stderr"
status=$?
cat "$bin/../work/restore-child.stderr" >&2
exit "$status"
`,
      { mode: 0o700 }
    );
    for (const tool of ['pg_controldata', 'psql']) {
      writeFileSync(
        join(shim, tool),
        `#!/bin/bash
bin="\${0%/*}"
tool="\${0##*/}"
printf '%s %s\\n' "$tool" "$*" >> "$bin/../work/admission.log"
exec "$bin/real/$tool" "$@"
`,
        { mode: 0o700 }
      );
    }
    writeFileSync(
      join(shim, 'pg_ctl'),
      `#!/bin/bash
bin="\${0%/*}"
printf 'pg_ctl %s\\n' "$*" >> "$bin/../work/admission.log"
"$bin/real/pg_ctl" "$@" || exit "$?"
if [[ "\${!#}" == start && -f "$bin/expose-socket" ]]; then
  chmod 0777 "\${2%/data}"/operation/socket-*/.s.PGSQL.5432
fi
if [[ "\${!#}" == stop && -f "$bin/fail-stop" ]]; then
  exit 97
fi
`,
      { mode: 0o700 }
    );
    writeFileSync(
      join(shim, 'docker'),
      `#!/bin/bash
printf 'docker %s\\n' "$*" >> "$ARG_LOG"
forward=()
forwarded_host=false
forwarded_port=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    -e)
      shift
      case "$1" in
        *=*) forward+=("$1") ;;
        PGHOST)
          [[ "$PGHOST" == host.docker.internal ]] || exit 96
          forward+=(PGHOST=127.0.0.1)
          forwarded_host=true ;;
        PGPORT)
          [[ "$PGPORT" == "$FIXTURE_SOURCE_PORT" ]] || exit 96
          forward+=("PGPORT=$PGPORT")
          forwarded_port=true ;;
        PG[A-Z]*) forward+=("$1=\${!1}") ;;
      esac ;;
    --mount|-v) shift ;;
    sh)
      # Interpret only the old fixture commands so master still exercises the red controls.
      path="\${2##*/backups/}"
      path="backups/\${path%%\\\"*}"
      case "$2" in
        pg_dump*) set -- pg_dump -Fc -f "$path" ;;
        pg_restore*) set -- pg_restore --clean --if-exists --no-owner --no-privileges "$path" ;;
        *) exit 95 ;;
      esac
      exec env -i PATH="$PATH" ARG_LOG="$ARG_LOG" "\${forward[@]}" /bin/bash -c '
        url="\${DATABASE_URL//host.docker.internal/127.0.0.1}"
        tool="$1"
        shift
        exec "$tool" "$@" -d "$url"
      ' fixture "$@" ;;
    pg_dump)
      "$forwarded_host" && "$forwarded_port" || exit 96
      shift
      exec env -i PATH="$PATH" ARG_LOG="$ARG_LOG" "\${forward[@]}" pg_dump "\${@/#\\/backups\\//backups/}" ;;
  esac
  shift
done
exit 95
`,
      { mode: 0o700 }
    );
  }, 60_000);

  afterAll(() => {
    baselineTarget?.stop();
    source?.stop();
    for (const dir of directories.filter(Boolean)) rmSync(dir, { recursive: true, force: true });
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('#1 rejects source URLs, aliases and loopback before connecting', async () => {
    writeFileSync(join(work, 'neon-export.json'), '{"categories":[]}');
    let connections = 0;
    const inert = createServer((socket) => {
      ++connections;
      socket.destroy();
    });
    await new Promise<void>((resolve) => inert.listen(0, '127.0.0.1', resolve));
    try {
      const address = inert.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address');
      for (const host of ['127.0.0.1', 'localhost']) {
        const url = `postgresql://fixture@${host}:${address.port}/${dbName}?connect_timeout=1`;
        for (const command of ['import-to-local', 'migrate-data']) {
          const status = await new Promise((resolve, reject) => {
            execFile(
              tsx,
              [join(repo, 'scripts/db-transfer.ts'), command],
              {
                cwd: work,
                timeout: 10_000,
                env: {
                  NODE_ENV: 'test',
                  PATH: process.env.PATH,
                  DATABASE_URL: url,
                  DB_TRANSFER_SOURCE_URL: url,
                  DB_TRANSFER_TARGET_URL: url,
                  CLICKMOJI_LOCAL_TARGET: 'cm-local-000000',
                },
              },
              (error) => {
                if (!error || typeof error.code === 'number') resolve(error?.code ?? 0);
                else reject(error);
              }
            );
          });
          expect(status).toBe(1);
        }
        const rejected = restore(work, [archiveName], {
          DATABASE_URL: url,
          CLICKMOJI_LOCAL_TARGET: 'cm-local-000000',
        });
        expect.soft(rejected.status, 'restore rejects the supplied URL').toBe(1);
      }
      expect(connections, 'no attempted connection to any supplied target or alias').toBe(0);
    } finally {
      inert.close();
    }
  });

  it.skipIf(!managed).each([
    ['cluster identifier', /cluster identity does not match/, false, false],
    ['database OID', /database identity does not match/, true, true],
    ['target directory permissions', /not private/, false, false],
    ['identity file permissions', /not private/, false, false],
    ['data directory permissions', /not private/, false, false],
    ['socket permissions', /not private/, true, false],
    ['target directory symlink', /not private/, false, false],
    ['identity file symlink', /not private/, false, false],
    ['operation lock', /already in use or needs recovery/, false, false],
  ] as const)(
    'rejects invalid %s before reading or writing a catalogue or restoring',
    async (kind, message, startsServer, readsOid) => {
      const db = target(true);
      const directory = join('/tmp', db.env.CLICKMOJI_LOCAL_TARGET!);
      const identity = join(directory, 'identity');
      const stamp = readFileSync(identity, 'utf8');
      const [system, oid] = stamp.trim().split(' ');
      const socketMarker = join(root, "bin with 'quotes'", 'expose-socket');
      const admissionLog = join(work, 'admission.log');
      const restoreLog = join(work, 'argv.log');
      const exportFile = join(work, 'neon-export.json');
      writeFileSync(exportFile, '{"categories":[]}');
      const deniedDirectory = `${directory}-renamed`;
      const deniedIdentity = join(directory, 'identity-renamed');
      const lock = join(directory, 'operation');
      let opened = 0;
      const inert = createServer((socket) => {
        ++opened;
        socket.destroy();
      });
      await new Promise<void>((resolve) => inert.listen(0, '127.0.0.1', resolve));
      try {
        const address = inert.address();
        if (!address || typeof address === 'string') throw new Error('Missing fixture address');
        const url = `postgresql://fixture@127.0.0.1:${address.port}/${dbName}`;
        const env = {
          ...db.env,
          PATH: dockerPath,
          DATABASE_URL: url,
          DB_TRANSFER_SOURCE_URL: url,
          DB_TRANSFER_TARGET_URL: url,
        };
        switch (kind) {
          case 'cluster identifier':
            writeFileSync(identity, `0 ${oid}\n`);
            break;
          case 'database OID':
            writeFileSync(identity, `${system} 0\n`);
            break;
          case 'target directory permissions':
            chmodSync(directory, 0o755);
            break;
          case 'identity file permissions':
            chmodSync(identity, 0o644);
            break;
          case 'data directory permissions':
            chmodSync(join(directory, 'data'), 0o755);
            break;
          case 'socket permissions':
            writeFileSync(socketMarker, '');
            break;
          case 'target directory symlink':
            renameSync(directory, deniedDirectory);
            symlinkSync(deniedDirectory, directory);
            break;
          case 'identity file symlink':
            renameSync(identity, deniedIdentity);
            symlinkSync(deniedIdentity, identity);
            break;
          case 'operation lock':
            mkdirSync(lock, { mode: 0o700 });
            break;
        }
        for (const [script, arg] of [
          ['db-transfer.ts', 'import-to-local'],
          ['db-transfer.ts', 'migrate-data'],
          ['db-restore.ts', archiveName],
        ]) {
          writeFileSync(admissionLog, '');
          writeFileSync(restoreLog, '');
          const result = await new Promise<{ status: number; stderr: string }>(
            (resolve, reject) => {
              execFile(
                tsx,
                [join(repo, 'scripts', script), arg],
                {
                  cwd: work,
                  timeout: 10_000,
                  env: { NODE_ENV: 'test', LC_ALL: 'C', ARG_LOG: restoreLog, ...env },
                },
                (error, _stdout, stderr) => {
                  if (!error) resolve({ status: 0, stderr });
                  else if (typeof error.code === 'number') resolve({ status: error.code, stderr });
                  else reject(error);
                }
              );
            }
          );
          expect.soft(result.status, script).toBe(1);
          expect.soft(result.stderr, script).toMatch(message);
          const log = readFileSync(admissionLog, 'utf8');
          expect.soft(/^pg_ctl .* start$/m.test(log), script).toBe(startsServer);
          const connections = log.split('\n').filter((line) => line.startsWith('psql '));
          expect.soft(connections, script).toHaveLength(readsOid ? 1 : 0);
          for (const command of connections) {
            expect.soft(command).toContain(`-h ${directory}/operation/socket-`);
            expect.soft(command).toContain(' -d postgres ');
            expect.soft(command).toContain('SELECT oid FROM pg_database');
          }
          expect.soft(readFileSync(restoreLog, 'utf8'), script).toBe('');
        }
        expect.soft(opened, 'connections to an unadmitted TCP endpoint').toBe(0);
      } finally {
        inert.close();
        if (existsSync(deniedDirectory)) {
          rmSync(directory);
          renameSync(deniedDirectory, directory);
        }
        if (existsSync(deniedIdentity)) {
          rmSync(identity);
          renameSync(deniedIdentity, identity);
        }
        chmodSync(directory, 0o700);
        chmodSync(join(directory, 'data'), 0o700);
        chmodSync(identity, 0o600);
        writeFileSync(identity, stamp);
        rmSync(socketMarker, { force: true });
        if (kind === 'operation lock') rmSync(lock, { recursive: true });
      }
      expect(db.sql(targetState)).toBe('Old product|1|1|preserved');
      expect(db.sql(preservedReferences)).toBe('old-p|old-p');
    }
  );

  it.each(['export/import', 'direct transfer'])(
    '#2 keeps private ownership and anonymous visibility after %s',
    async (mode) => {
      const db = target();
      if (mode === 'export/import') {
        ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
        ok(
          transfer(
            work,
            'import-to-local',
            managed
              ? {
                  ...db.env,
                  DATABASE_URL: source.url,
                  DB_TRANSFER_TARGET_URL: source.url,
                  PGHOSTADDR: '127.0.0.1',
                  PGDATABASE: dbName,
                  PGPORT: String(testPort),
                }
              : db.env
          )
        );
      } else {
        ok(transfer(work, 'migrate-data', { ...db.env, DB_TRANSFER_SOURCE_URL: source.url }));
      }
      const products = await db.read(anonymousProducts);
      expect(products.map(({ name }) => name)).toEqual(['Public']);
      expect(db.sql(`SELECT "isGlobal", "createdById" FROM products WHERE name='Private'`)).toBe(
        'f|owner'
      );
    }
  );

  function transferPictures(command: string, env: Record<string, string | undefined>) {
    if (command === 'import-to-local') {
      ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
    }
    return transfer(work, command, { ...env, DB_TRANSFER_SOURCE_URL: source.url });
  }

  // AGE-2095: an absent Spanish field means "the source does not know", never "no name".
  const spanishState = `SELECT string_agg(id || '=' || coalesce("nameEs", 'null'), ',' ORDER BY id)
    FROM (SELECT id, "nameEs" FROM categories UNION ALL SELECT id, "nameEs" FROM products) named`;
  const setSpanish = (sql: (query: string) => string, value: string) =>
    sql(`UPDATE categories SET "nameEs"=${value}; UPDATE products SET "nameEs"=${value};`);

  describe.each(['import-to-local', 'migrate-data'])('Spanish names in %s', (command) => {
    it('carries a name and an explicit null', () => {
      const db = target();
      db.sql(sourceData);
      setSpanish(db.sql, `'Local'`);
      source.sql(`UPDATE categories SET "nameEs"='Nueva' WHERE id='a';
        UPDATE products SET "nameEs"='Pública' WHERE id='public';`);
      try {
        ok(transferPictures(command, db.env));
        expect(db.sql(spanishState)).toBe('a=Nueva,private=null,public=Pública,z=null');
      } finally {
        setSpanish(source.sql, 'NULL');
      }
    });

    it('keeps the names of matching ids when the source has no Spanish columns', () => {
      const db = target();
      db.sql(sourceData);
      setSpanish(db.sql, `'Local'`);
      source.sql(`ALTER TABLE categories RENAME COLUMN "nameEs" TO "hiddenEs";
        ALTER TABLE products RENAME COLUMN "nameEs" TO "hiddenEs";`);
      try {
        ok(transferPictures(command, db.env));
        expect(db.sql(spanishState)).toBe('a=Local,private=Local,public=Local,z=Local');
      } finally {
        source.sql(`ALTER TABLE categories RENAME COLUMN "hiddenEs" TO "nameEs";
          ALTER TABLE products RENAME COLUMN "hiddenEs" TO "nameEs";`);
      }
    });
  });

  it('Spanish names of a wrong type stop an import before it writes', () => {
    const db = target();
    db.sql(sourceData);
    setSpanish(db.sql, `'Local'`);
    ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
    const file = join(work, 'neon-export.json');
    const exported = readFileSync(file, 'utf8');
    expect(exported).toContain('"nameEs": null');
    writeFileSync(file, exported.replace('"nameEs": null', '"nameEs": 7'));
    const result = transfer(work, 'import-to-local', db.env);
    expect(result.status).toBe(1);
    expect(db.sql(spanishState)).toBe('a=Local,private=Local,public=Local,z=Local');
  });

  for (const command of ['import-to-local', 'migrate-data']) {
    it(`B1 ${command} replaces a complete picture group through both visibility transitions`, async () => {
      const db = target();
      db.sql(
        sourceData +
          `
        UPDATE products SET "isCustom"=true, "isGlobal"=false, "createdById"='owner',
          "imageUrl"='/target-private-main.webp', "imageTextLocale"='en',
          "localizedImages"='{"en":"/target-private-en.webp"}',
          "imageUrlEn"='/target-private-en.webp' WHERE id='public';
        UPDATE products SET "isGlobal"=true, "createdById"=NULL WHERE id='private';
      `
      );
      expect((await db.read(anonymousProducts)).map(({ id }) => id)).toEqual(['private']);
      source.sql(`
        UPDATE products SET "isCustom"=true, "imageUrl"='/source-public-main.webp',
          "imageTextLocale"='ru',
          "localizedImages"='{"en":"/source-public-en.webp","es":"/source-public-es.webp"}',
          "imageUrlEn"='/source-public-en.webp' WHERE id='public';
        UPDATE products SET "isCustom"=true, "imageUrl"='/source-private-main.webp',
          "imageTextLocale"='none' WHERE id='private';
      `);
      try {
        ok(transferPictures(command, db.env));
        const products = await db.read(anonymousProducts);
        expect(products.map(({ id }) => id)).toEqual(['public']);
        expect(productImageUrl(products[0], 'en')).toBe('/source-public-en.webp');
        expect(productImageUrl(products[0], 'ru')).toBe('/source-public-main.webp');
        expect(productImageUrl(products[0], 'es')).toBe('/source-public-es.webp');
        expect(db.sql(pictureState)).toBe(source.sql(pictureState));
      } finally {
        source.sql(`UPDATE products SET "isCustom"=false, "imageUrl"=NULL,
          "imageTextLocale"=NULL, "localizedImages"=NULL, "imageUrlEn"=NULL`);
      }
    });

    it(`B1 ${command} refuses an unverified legacy image and preserves the target`, async () => {
      const db = target();
      db.sql(
        sourceData +
          `
        UPDATE products SET "isCustom"=true, "isGlobal"=false, "createdById"='owner',
          "imageUrl"='/retained-main.webp', "imageTextLocale"='ru',
          "localizedImages"='{"en":"/retained-en.webp"}',
          "imageUrlEn"='/retained-en.webp' WHERE id='public';
      ` +
          catalogueWriteWitness
      );
      const before = db.sql(pictureState);
      source.sql(`UPDATE products SET "imageUrlEn"='/unverified-legacy.webp' WHERE id='public'`);
      try {
        const result = transferPictures(command, db.env);
        expect.soft(result.status).toBe(1);
        expect.soft(result.stderr).toContain('Product legacy English image does not match');
        expect.soft(db.sql(pictureState)).toBe(before);
        expect.soft(db.sql(attemptedCatalogueWrite)).toBe('f');
        expect((await db.read(anonymousProducts)).map(({ id }) => id)).toEqual([]);
      } finally {
        source.sql(`UPDATE products SET "imageUrlEn"=NULL WHERE id='public'`);
      }
    });

    it(`B1 ${command} refuses to publish a retained private variant picture`, async () => {
      const db = target();
      db.sql(
        sourceData +
          `
        UPDATE products SET "isGlobal"=false, "createdById"='owner' WHERE id='public';
        INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "localizedImages", "updatedAt")
          VALUES ('local-variant','Variant','Variant','v','public','{"en":"/target-variant.webp"}',now());
      ` +
          catalogueWriteWitness
      );
      const before = db.sql(pictureState);
      const result = transferPictures(command, db.env);
      expect.soft(result.status).toBe(1);
      expect
        .soft(result.stderr)
        .toContain('Replacement would expose retained private variant images');
      expect.soft(db.sql(pictureState)).toBe(before);
      expect.soft(db.sql(attemptedCatalogueWrite)).toBe('f');
      expect(db.sql(`SELECT "localizedImages"->>'en' FROM product_variants`)).toBe(
        '/target-variant.webp'
      );
      expect((await db.read(anonymousProducts)).map(({ id }) => id)).toEqual([]);
    });
  }

  it.each(['missing image fields', 'malformed localized dictionary'])(
    'B1 import refuses a file with %s before any catalogue write',
    (kind) => {
      const db = target();
      db.sql(sourceData + catalogueWriteWitness);
      const before = db.sql(pictureState);
      ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
      const path = join(work, 'neon-export.json');
      const contents = JSON.parse(readFileSync(path, 'utf8'));
      const product = contents.categories[0].products[0];
      if (kind === 'missing image fields') delete product.imageTextLocale;
      else product.localizedImages = { en: { url: '/wrong-shape.webp' } };
      writeFileSync(path, JSON.stringify(contents));
      const result = transfer(work, 'import-to-local', db.env);
      expect.soft(result.status).toBe(1);
      expect.soft(result.stderr).toContain('Invalid or missing product image metadata');
      expect(db.sql(pictureState)).toBe(before);
      expect(db.sql(attemptedCatalogueWrite)).toBe('f');
    }
  );

  it.skipIf(!managed)('reports committed transfer separately from local cleanup failure', () => {
    const db = target();
    const marker = join(root, "bin with 'quotes'", 'fail-stop');
    writeFileSync(marker, '');
    try {
      const result = transferPictures('migrate-data', { ...db.env, PATH: dockerPath });
      expect(result.status).toBe(1);
      expect.soft(result.stderr).toContain('Catalogue replacement committed; local cleanup failed');
      const lock = join('/tmp', db.env.CLICKMOJI_LOCAL_TARGET!, 'operation');
      if (existsSync(lock)) rmSync(lock, { recursive: true });
      expect(db.sql(pictureState)).toBe(source.sql(pictureState));
    } finally {
      rmSync(marker);
    }
  });

  it('#2 refuses legacy visibility and unknown owners before replacing the catalogue', () => {
    const db = target(true);
    db.sql('DELETE FROM items; DELETE FROM favorites');
    writeFileSync(
      join(work, 'neon-export.json'),
      JSON.stringify({
        categories: [
          {
            id: 'a',
            name: 'New',
            nameEn: 'New',
            emoji: 'n',
            order: 1,
            isCustom: false,
            imageUrl: null,
            products: [
              {
                id: 'p',
                name: 'Private',
                nameEn: 'Private',
                emoji: 'p',
                isCustom: false,
                imageUrl: null,
              },
            ],
          },
        ],
      })
    );
    const legacy = transfer(work, 'import-to-local', db.env);
    expect(legacy.status, 'legacy visibility must be rejected').toBe(1);
    expect(legacy.stderr).toContain('Export lacks explicit product visibility or ownership');
    expect(db.sql(targetState)).toBe('Old product|0|0|preserved');
    const rejected = target();
    rejected.sql("UPDATE users SET id = 'different-id' WHERE id = 'owner'");
    ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
    expect(
      transfer(work, 'import-to-local', rejected.env).status,
      'email cannot stand in for the user ID'
    ).toBe(1);
    expect(rejected.sql('SELECT count(*) FROM categories')).toBe('0');
  });

  it('#5 refuses a replacement that would cascade into local lists and favorites', () => {
    const db = target(true);
    const result = transfer(work, 'migrate-data', {
      ...db.env,
      DB_TRANSFER_SOURCE_URL: source.url,
    });
    expect(result.status, 'the replacement omits a locally referenced product').toBe(1);
    expect(db.sql(targetState)).toBe('Old product|1|1|preserved');
  });

  it.each([
    ['#1', 'import-to-local'],
    ['#5', 'migrate-data'],
  ])('%s rolls back %s after a write and retries safely', (_, command) => {
    const db = target(true);
    // A successful retry has compatible IDs once the referenced rows have been moved into the source.
    source.sql(oldData.split('INSERT INTO lists')[0].replace("'o',1", "'o',3"));
    try {
      db.sql(unreferencedData + failureTrigger);
      ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
      const env = { ...db.env, DB_TRANSFER_SOURCE_URL: source.url };
      const result = transfer(work, command, env);
      expect(result.status, 'a late insertion must fail').toBe(1);
      expect(db.sql('SELECT last_value FROM write_witness'), 'the trigger saw earlier writes').toBe(
        '2'
      );
      expect(db.sql(targetState), 'independent read after failure').toBe(
        'Obsolete product,Old product|1|1|preserved'
      );
      expect(db.sql(obsoleteState), 'deleted rows are restored by rollback').toBe('1|1');
      expect(db.sql(preservedReferences)).toBe('old-p|old-p');
      db.sql('DROP TRIGGER refuse_late ON products');
      ok(transfer(work, command, env));
      expect(db.sql(targetState)).toBe('Old product,Private,Public|1|1|preserved');
      expect(db.sql(obsoleteState), 'successful retry deletes both obsolete rows').toBe('0|0');
      expect(db.sql(preservedReferences)).toBe('old-p|old-p');
      ok(transfer(work, command, env));
      expect(db.sql(targetState)).toBe('Old product,Private,Public|1|1|preserved');
    } finally {
      source.sql("DELETE FROM categories WHERE id = 'old'");
    }
  });

  const rearrangements = [
    {
      name: 'swaps category names',
      sql: `UPDATE categories SET name='temporary' WHERE id='a';
            UPDATE categories SET name='New' WHERE id='z';
            UPDATE categories SET name='Late' WHERE id='a';`,
      categories: 'a:Late:1,z:New:2,old:Old:3',
      productCategory: 'old',
    },
    {
      name: 'swaps category orders',
      sql: `UPDATE categories SET "order"=10 WHERE id='a';
            UPDATE categories SET "order"=1 WHERE id='z';
            UPDATE categories SET "order"=2 WHERE id='a';`,
      categories: 'z:Late:1,a:New:2,old:Old:3',
      productCategory: 'old',
    },
    {
      name: 'inserts a category in the middle',
      sql: `UPDATE categories SET "order"=4 WHERE id='old';
            UPDATE categories SET "order"=3 WHERE id='z';
            INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt")
              VALUES ('middle','Middle','Middle','m',2,now());`,
      categories: 'a:New:1,middle:Middle:2,z:Late:3,old:Old:4',
      productCategory: 'old',
    },
    {
      name: 'replaces a category in the same name and order slot',
      sql: `UPDATE categories SET name='temporary', "order"=10 WHERE id='old';
            INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt")
              VALUES ('replacement','Old','Old','o',3,now());
            UPDATE products SET "categoryId"='replacement' WHERE id='old-p';
            DELETE FROM categories WHERE id='old';`,
      categories: 'a:New:1,z:Late:2,replacement:Old:3',
      productCategory: 'replacement',
    },
  ];
  for (const command of ['import-to-local', 'migrate-data']) {
    it.each(rearrangements)(`${command} $name with references and a safe rerun`, (fixture) => {
      const db = target(true);
      db.sql(`UPDATE categories SET "order"=3 WHERE id='old';` + sourceData);
      source.sql(oldData.split('INSERT INTO lists')[0].replace("'o',1", "'o',3"));
      try {
        source.sql(fixture.sql);
        const env = { ...db.env, DB_TRANSFER_SOURCE_URL: source.url };
        if (command === 'import-to-local') {
          ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
        }
        for (const attempt of ['replacement', 'rerun']) {
          const result = transfer(work, command, env);
          expect(result.status, `${attempt}: ${result.stderr}`).toBe(0);
          expect(
            db.sql(
              `SELECT string_agg(id || ':' || name || ':' || "order", ',' ORDER BY "order") FROM categories`
            )
          ).toBe(fixture.categories);
          expect(db.sql(`SELECT "categoryId" FROM products WHERE id='old-p'`)).toBe(
            fixture.productCategory
          );
          expect(db.sql(preservedReferences)).toBe('old-p|old-p');
        }
      } finally {
        source.sql(`DELETE FROM categories WHERE id NOT IN ('a','z');
          UPDATE categories SET name='temporary', "order"=10 WHERE id='a';
          UPDATE categories SET name='Late', "order"=2 WHERE id='z';
          UPDATE categories SET name='New', "order"=1 WHERE id='a';`);
      }
    });
  }

  it('#6 sends a production workflow backup through Docker and pg_dump without secret argv or logs', () => {
    const yaml = readFileSync(join(repo, '.github/workflows/migrate-production.yml'), 'utf8');
    const step = yaml.match(/- name: Backup production database\n([\s\S]+?)\n      - name:/)?.[1];
    if (!step) throw new Error('Missing production backup step');
    const script = step
      .split('        run: |\n')[1]
      .trimEnd()
      .replace(/^ {10}/gm, '')
      .replaceAll('${{ steps.meta.outputs.file_name }}', '${BACKUP_FILE_NAME}');
    const scriptFile = join(work, "workflow 'backup'.sh");
    writeFileSync(scriptFile, script, { mode: 0o600 });
    const log = join(work, 'argv.log');
    for (const success of [true, false]) {
      writeFileSync(log, '');
      const url = success ? backupSource.url : backupSource.url.replace(dbName, 'missing_db');
      const result = spawnSync('/bin/bash', ['-e', '--', scriptFile], {
        cwd: work,
        env: {
          NODE_ENV: 'test',
          LC_ALL: 'C',
          PATH: dockerPath,
          ARG_LOG: log,
          FIXTURE_SOURCE_PORT: String(testPort),
          GITHUB_WORKSPACE: repo,
          PROD_DATABASE_URL: url,
          DATABASE_URL: url,
          BACKUP_FILE_NAME: 'workflow-fixture.dump',
        },
        encoding: 'utf8',
        timeout: 25_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(result.status).toBe(success ? 0 : 1);
      const argv = readFileSync(log, 'utf8');
      expect(argv).toMatch(/^docker /m);
      expect(argv).toMatch(/^pg_dump /m);
      for (const tool of ['docker', 'pg_dump']) {
        const command = argv.split('\n').find((line) => line.startsWith(`${tool} `));
        expect.soft(command, `${tool} argv`).not.toContain('fixture-secret-1896');
      }
      expect.soft(result.stdout, 'stdout').not.toContain('fixture-secret-1896');
      expect.soft(result.stderr, 'stderr').not.toContain('fixture-secret-1896');
    }
    expect(
      readFileSync(join(work, 'backups/workflow-fixture.dump')).subarray(0, 5).toString()
    ).toBe('PGDMP');
  });

  it('#7 restores atomically on a late schema failure, then restores a valid archive to the admitted DB', () => {
    const db = target(true);
    db.sql("COMMENT ON TABLE products IS 'original products table'");
    const productTableComment = "SELECT obj_description('products'::regclass)";
    // The late post-data failure occurs after table drops, recreation and COPY.
    source.sql(
      "CREATE FUNCTION abort_index(n text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN IF current_setting('application_name')='pg_restore' THEN RAISE EXCEPTION 'fixture-secret-1896 late fixture failure'; END IF; RETURN n; END $$; CREATE INDEX fail_after_copy ON products (abort_index(name));"
    );
    try {
      const failed = 'fail-late.dump';
      ok(run(repo, 'pg_dump', ['-Fc', '-f', join(work, 'backups', failed)], source.env));
      const argv = join(work, 'argv.log');
      writeFileSync(argv, '');
      const env = {
        ...db.env,
        ...(managed
          ? {
              DATABASE_URL: source.url,
              DB_TRANSFER_TARGET_URL: source.url,
              PGHOST: '127.0.0.1',
              PGHOSTADDR: '127.0.0.1',
              PGPORT: String(testPort),
              PGDATABASE: dbName,
              PGUSER: 'fixture',
              PGPASSWORD: password,
              PGSERVICE: 'unauthorized',
            }
          : {}),
      };
      const failure = restore(work, [failed], env);
      expect(failure.status, 'restore fails at post-data index creation').toBe(1);
      expect(readFileSync(join(work, 'restore-child.stderr'), 'utf8')).toContain(
        'fixture-secret-1896 late fixture failure'
      );
      expect
        .soft(db.sql(productTableComment), 'the dropped table retains its original comment')
        .toBe('original products table');
      expect(db.sql(targetState)).toBe('Old product|1|1|preserved');
      expect(db.sql(preservedReferences)).toBe('old-p|old-p');
      const success = restore(work, [archiveName], env);
      expect(success.status, success.stderr).toBe(0);
      expect(readFileSync(join(work, 'restore-child.stderr'), 'utf8')).not.toContain(
        'password file'
      );
      expect(db.sql(productTableComment)).toBe('');
      expect(db.sql('SELECT current_database(), count(*) FROM products')).toBe(
        'clickmoji_target|2'
      );
      expect(source.sql('SELECT count(*) FROM products')).toBe('2');
      const args = readFileSync(argv, 'utf8');
      const commands = args.split('\n').filter((line) => line.startsWith('pg_restore '));
      expect(commands).toHaveLength(2);
      for (const command of commands) {
        expect(command).toContain(`-h /tmp/${db.env.CLICKMOJI_LOCAL_TARGET}/operation/socket-`);
        expect(command).toContain('-d clickmoji_target');
      }
      expect(existsSync(join('/tmp', db.env.CLICKMOJI_LOCAL_TARGET ?? '', 'operation'))).toBe(
        false
      );
      expect(args, 'restore argv').not.toContain('fixture-secret-1896');
      for (const result of [failure, success]) {
        expect(result.stdout, 'restore stdout').not.toContain('fixture-secret-1896');
        expect(result.stderr, 'restore stderr').not.toContain('fixture-secret-1896');
      }
    } finally {
      source.sql('DROP INDEX fail_after_copy; DROP FUNCTION abort_index(text)');
    }
  });

  it('#6 keeps restore credentials out of each process argv and both output streams', () => {
    const db = target();
    const broken = 'invalid.dump';
    writeFileSync(join(work, 'backups', broken), 'invalid archive fixture');
    const log = join(work, 'argv.log');
    for (const name of [archiveName, broken]) {
      writeFileSync(log, '');
      const result = restore(work, [name], {
        ...db.env,
        DATABASE_URL: db.env.DATABASE_URL ?? source.url,
        PGPASSWORD: password,
      });
      expect(result.status).toBe(name === archiveName ? 0 : 1);
      const commands = readFileSync(log, 'utf8').trim().split('\n');
      expect(commands.some((line) => line.startsWith('pg_restore '))).toBe(true);
      for (const command of commands) {
        expect.soft(command, 'restore process argv').not.toContain('fixture-secret-1896');
      }
      expect.soft(result.stdout, 'restore stdout').not.toContain('fixture-secret-1896');
      expect.soft(result.stderr, 'restore stderr').not.toContain('fixture-secret-1896');
    }
  });

  it('#8 chooses by mtime with stable equal-time selection and honors an explicit file', () => {
    const db = target();
    const dir = join(root, 'selection');
    const copies = join(dir, 'backups');
    mkdirSync(copies, { recursive: true });
    const newest = join(copies, 'a-new.dump');
    const older = join(copies, 'z-old.dump');
    writeFileSync(newest, readFileSync(join(work, 'backups', archiveName)));
    writeFileSync(older, 'older fixture');
    utimesSync(newest, 4, 4);
    utimesSync(older, 2, 2);
    const latest = restore(dir, [], db.env);
    expect(latest.stdout).toContain('a-new.dump');
    expect(latest.status).toBe(0);
    utimesSync(older, 4, 4);
    expect(restore(dir, [], db.env).stdout).toContain('a-new.dump');
    expect(restore(dir, ['z-old.dump'], db.env).stdout).toContain('z-old.dump');
  });

  it('#9 writes the actual default export to a Git-ignored path', () => {
    const ignored = join(work, 'neon-export.json');
    ok(transfer(work, 'export-neon', { DATABASE_URL: source.url }));
    expect(readFileSync(ignored, 'utf8')).toContain('Private');
    const check = run(repo, 'git', ['check-ignore', '--no-index', 'neon-export.json']);
    expect(check.status).toBe(0);
  });

  it('#10 disables inherited xtrace before looking up and using the scheduled URL', () => {
    const home = join(root, 'home');
    const bin = join(root, 'scheduled-bin');
    mkdirSync(home);
    mkdirSync(bin);
    const npm = join(bin, 'npm');
    const security = join(bin, 'security');
    writeFileSync(npm, '#!/bin/bash\n[[ "$DATABASE_URL" = "$FIXTURE_SECRET" ]] && echo invoked\n');
    writeFileSync(
      security,
      '#!/bin/bash\nprintf "%s\\n" "$FIXTURE_SECRET"\nexit "$FIXTURE_STATUS"\n'
    );
    chmodSync(npm, 0o700);
    chmodSync(security, 0o700);
    for (const status of [0, 1]) {
      const result = spawnSync(
        '/bin/bash',
        ['-x', '--', join(repo, 'scripts/backup/run-scheduled.sh')],
        {
          cwd: work,
          env: {
            NODE_ENV: 'test',
            LC_ALL: 'C',
            HOME: home,
            PATH: `${bin}:${process.env.PATH}`,
            FIXTURE_SECRET: source.url,
            FIXTURE_STATUS: String(status),
          },
          encoding: 'utf8',
          timeout: 25_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      expect(result.status).toBe(status);
      expect(result.stdout.includes('invoked')).toBe(status === 0);
      expect.soft(result.stdout, 'scheduled stdout').not.toContain('fixture-secret-1896');
      expect.soft(result.stderr, 'scheduled stderr').not.toContain('fixture-secret-1896');
    }
  });
});
