// @vitest-environment node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disposableDatabases } from '@/test/disposable-databases';

// AGE-2090, PR C (FR-5): the table in which the save of an own product counts itself exists in the database only.
// Opt-in: INTEGRATION_DATABASE_URL names a database on 127.0.0.1 of a disposable PostgreSQL 17 server.
// That database is not read or written: the test makes databases of its own beside it and removes them, so
// the user needs CREATEDB.
const url = process.env.INTEGRATION_DATABASE_URL;
const repo = process.cwd();
const MIGRATION = '20261227000000_add_own_product_saves';

type Row = Record<string, unknown>;
type State = Record<string, Row[]>;
type Result = { status: number; output: string };

// Rows of the person who saves products, of another person, and of what hangs on them.
const ROWS_OF_MASTER = `
  INSERT INTO users (id, email, name, "updatedAt") VALUES
    ('anna', 'anna@example.test', 'Анна', now()), ('boris', 'boris@example.test', 'Борис', now());
  INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
    VALUES ('fruit', 'Фрукты', 'Fruit', '🍎', 1, now());
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "updatedAt")
    VALUES ('quince', 'Айва', 'Quince', '', 'fruit', false, 'anna', now());
  INSERT INTO lists (id, name, "userId", "updatedAt") VALUES ('list', 'Список', 'anna', now());
  INSERT INTO list_histories (id, "listName", "userId", "listId") VALUES ('history', 'Список', 'anna', 'list');
  INSERT INTO list_history_items (id, "historyId", "productId", "productName", "productEmoji", "categoryName", "addedAt")
    VALUES ('own', 'history', 'quince', 'Айва', '', 'Фрукты', now());
  INSERT INTO ai_usage_counters ("userId", "windowStart", count, "updatedAt") VALUES ('anna', '2026-12-26', 3, now());`;

describe.skipIf(!url)('the table of the saves of own products', { timeout: 90_000 }, () => {
  const prefix = `own_product_saves_${randomUUID().slice(0, 8)}`;
  const clients: Client[] = [];
  let server: Client;
  const databases = disposableDatabases({ query: (sql) => server.query(sql) }, prefix);
  let work: string;
  // The schema of `master` before this migration, with rows in it.
  let old: string;

  const urlOf = (database: string) => {
    const parsed = new URL(url!);
    parsed.pathname = `/${database}`;
    return parsed.href;
  };
  async function connect(database: string) {
    const client = new Client({ connectionString: urlOf(database) });
    await client.connect();
    clients.push(client);
    return client;
  }
  // The command of the Production workflow. `folder` limits it to a part of the migrations, so that the
  // result stays the same when later ones are added.
  const prisma = (database: string, args: string[], folder?: string) =>
    new Promise<Result>((resolve) => {
      execFile(
        process.execPath,
        [
          join(repo, 'node_modules/prisma/build/index.js'),
          'migrate',
          ...args,
          ...(folder ? ['--config', join(work, folder, 'prisma.config.mjs')] : []),
        ],
        {
          cwd: repo,
          env: {
            NODE_ENV: 'test',
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            DATABASE_URL: urlOf(database),
            CHECKPOINT_DISABLE: '1',
          },
          timeout: 60_000,
        },
        (error, stdout, stderr) =>
          resolve({
            status: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
            output: stdout + stderr,
          })
      );
    });
  async function deploy(database: string, folder?: string) {
    const result = await prisma(database, ['deploy'], folder);
    expect(result.status, result.output).toBe(0);
  }
  function migrationsUpTo(folder: string, wanted: (name: string) => boolean) {
    const from = join(repo, 'prisma/migrations');
    const to = join(work, folder, 'migrations');
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      if (name === 'migration_lock.toml' || wanted(name)) {
        cpSync(join(from, name), join(to, name), { recursive: true });
      }
    }
    writeFileSync(
      join(work, folder, 'prisma.config.mjs'),
      `export default ${JSON.stringify({
        schema: join(repo, 'prisma/schema.prisma'),
        migrations: { path: to },
      }).replace(/}$/, ', datasource: { url: process.env.DATABASE_URL } }')};\n`
    );
  }

  /** Every row of every table, except the journal of Prisma. */
  async function stateOf(client: Client): Promise<State> {
    const tables = await client.query<{ name: string }>(`
      SELECT relname::text AS name FROM pg_class
      WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname <> '_prisma_migrations'
      ORDER BY 1`);
    const state: State = {};
    for (const { name } of tables.rows) {
      const rows = await client.query<{ row: Row }>(
        `SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY to_jsonb(t)::text COLLATE "C"`
      );
      state[name] = rows.rows.map(({ row }) => row);
    }
    return state;
  }
  /** The table as the database describes it: nothing, or its columns and constraints. */
  const tableOf = async (client: Client) => ({
    columns: (
      await client.query({
        text: `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)
          FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = to_regclass('own_product_saves') AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        rowMode: 'array',
      })
    ).rows,
    constraints: (
      await client.query({
        text: `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
          WHERE conrelid = to_regclass('own_product_saves') AND contype <> 'n' ORDER BY conname`,
        rowMode: 'array',
      })
    ).rows,
  });
  const ABSENT = { columns: [], constraints: [] };
  const ADDED = {
    columns: [
      ['userId', 'text', true, null],
      [
        'savedAt',
        'timestamp(3) without time zone[]',
        true,
        '(ARRAY[]::timestamp without time zone[])::timestamp(3) without time zone[]',
      ],
    ],
    constraints: [
      ['own_product_saves_pkey', 'PRIMARY KEY ("userId")'],
      [
        'own_product_saves_userId_fkey',
        'FOREIGN KEY ("userId") REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
      ],
    ],
  };
  const withTable = (state: State): State => ({ ...state, own_product_saves: [] });

  beforeAll(async () => {
    if (new URL(url!).hostname !== '127.0.0.1') {
      throw new Error('This fixture creates and drops databases: only a server on 127.0.0.1');
    }
    work = mkdtempSync(join(tmpdir(), 'own-product-saves-'));
    migrationsUpTo('before', (name) => name < MIGRATION);
    migrationsUpTo('after', (name) => name <= MIGRATION);
    server = new Client({ connectionString: url });
    await server.connect();
    expect((await server.query('SHOW server_version_num')).rows[0].server_version_num).toMatch(
      /^17/
    );

    old = await databases.create();
    await deploy(old, 'before');
    const client = await connect(old);
    await client.query(ROWS_OF_MASTER);
    await closeClients();
  }, 120_000);

  // A database with an open connection cannot be a template.
  const closeClients = () => Promise.all(clients.splice(0).map((client) => client.end()));
  afterEach(closeClients);

  afterAll(async () => {
    // Each step also runs when the one before it fails.
    try {
      await closeClients();
    } finally {
      try {
        await databases.removeAll();
      } finally {
        // Set only once mkdtemp has made this folder.
        if (work) rmSync(work, { recursive: true, force: true });
        await server?.end();
      }
    }
  }, 60_000);

  it('is added by migrate deploy on an empty database', async () => {
    const database = await databases.create();
    await deploy(database);
    expect(await tableOf(await connect(database))).toEqual(ADDED);
  });

  it('is added beside the rows of master, which stay as they were', async () => {
    const database = await databases.create(old);
    const client = await connect(database);
    expect(await tableOf(client)).toEqual(ABSENT);
    const before = await stateOf(client);
    expect(before.users).toHaveLength(2);
    expect(before.list_history_items).toHaveLength(1);

    await deploy(database, 'after');

    expect(await tableOf(client)).toEqual(ADDED);
    expect(await stateOf(client)).toEqual(withTable(before));
  });

  it('keeps one row per person, empty by default, and deletes it with the person', async () => {
    const database = await databases.create(old);
    await deploy(database, 'after');
    const client = await connect(database);
    const insert = (userId: string) =>
      client.query('INSERT INTO own_product_saves ("userId") VALUES ($1)', [userId]);
    const rows = async () =>
      (
        await client.query(
          'SELECT "userId", cardinality("savedAt") AS saves FROM own_product_saves ORDER BY 1'
        )
      ).rows;

    await insert('anna');
    await insert('boris');
    expect(await rows()).toEqual([
      { userId: 'anna', saves: 0 },
      { userId: 'boris', saves: 0 },
    ]);
    await expect(insert('anna')).rejects.toMatchObject({
      code: '23505',
      constraint: 'own_product_saves_pkey',
    });
    await expect(insert('nobody')).rejects.toMatchObject({
      code: '23503',
      constraint: 'own_product_saves_userId_fkey',
    });

    await client.query(`DELETE FROM users WHERE id = 'anna'`);
    expect(await rows()).toEqual([{ userId: 'boris', saves: 0 }]);
  });

  it('a busy table of users fails the migration, which adds nothing and can be repeated', async () => {
    const database = await databases.create(old);
    const holder = await connect(database);
    const watcher = await connect(database);
    const before = await stateOf(watcher);
    // The lock of an ordinary write: the weakest one that is in the way of a new foreign key.
    await holder.query('BEGIN; LOCK TABLE users IN ROW EXCLUSIVE MODE');

    let ended: Result | undefined;
    const attempt = prisma(database, ['deploy'], 'after').then((result) => (ended = result));
    for (;;) {
      const { rows } = await watcher.query(`
        SELECT mode FROM pg_locks WHERE NOT granted AND relation = 'users'::regclass`);
      if (rows.length > 0) {
        expect(rows).toEqual([{ mode: 'ShareRowExclusiveLock' }]);
        break;
      }
      if (ended) throw new Error(`The migration did not wait for the table: ${ended.output}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const waiting = Date.now();
    const failed = await attempt;
    const waited = Date.now() - waiting;
    expect(waited).toBeGreaterThan(4_000);
    expect(waited).toBeLessThan(10_000);
    expect(failed.status).toBe(1);
    // Prisma hides the lock timeout behind the next statement that it sends itself.
    expect(failed.output).toContain('current transaction is aborted');
    expect(await tableOf(watcher)).toEqual(ABSENT);
    expect(await stateOf(watcher)).toEqual(before);

    // The table is free again, but Prisma remembers the attempt until it is told that nothing was applied.
    await holder.query('COMMIT');
    const refused = await prisma(database, ['deploy'], 'after');
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('P3009');
    expect(await tableOf(watcher)).toEqual(ABSENT);

    const resolved = await prisma(database, ['resolve', '--rolled-back', MIGRATION], 'after');
    expect(resolved.status, resolved.output).toBe(0);
    await deploy(database, 'after');
    expect(await tableOf(watcher)).toEqual(ADDED);
    expect(await stateOf(watcher)).toEqual(withTable(before));
  });
});
