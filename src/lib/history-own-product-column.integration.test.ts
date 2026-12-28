// @vitest-environment node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import { disposableDatabases } from '@/test/disposable-databases';

// Each proof ships in SQL before the Prisma client knows about it (AGE-2090, AGE-2159).
// Opt-in: INTEGRATION_DATABASE_URL names a database on 127.0.0.1 of a disposable PostgreSQL 17 server.
// That database is not read or written: the test makes databases of its own beside it and removes them, so
// the user needs CREATEDB.
const url = process.env.INTEGRATION_DATABASE_URL;
const repo = process.cwd();
const COLUMNS = [
  { column: 'productWasOwn', migration: '20261226000000_add_history_own_product' },
  { column: 'variantWasVisible', migration: '20261228000000_add_history_variant_proof' },
];

type Row = Record<string, unknown>;
type State = Record<string, Row[]>;
type Result = { status: number; output: string };

// Rows of every shape that a history row has today: with a product and a variant, and after the product is gone.
const ROWS_OF_MASTER = `
  INSERT INTO users (id, email, name, "updatedAt") VALUES ('anna', 'anna@example.test', 'Анна', now());
  INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
    VALUES ('fruit', 'Фрукты', 'Fruit', '🍎', 1, now());
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "updatedAt") VALUES
    ('apple', 'Яблоко', 'Apple', '🍏', 'fruit', true, NULL, now()),
    ('quince', 'Айва', 'Quince', '', 'fruit', false, 'anna', now());
  INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "updatedAt")
    VALUES ('gala', 'Гала', 'Gala', '', 'apple', now());
  INSERT INTO lists (id, name, "userId", "updatedAt") VALUES ('list', 'Список', 'anna', now());
  INSERT INTO list_histories (id, "listName", "userId", "listId") VALUES ('history', 'Список', 'anna', 'list');
  INSERT INTO list_history_items (id, "historyId", "productId", "variantId", "productName", "productEmoji",
      "categoryName", "variantName", "productImageUrl", "localizedImages", note, "isPurchased", "addedAt")
    VALUES
      ('shared', 'history', 'apple', 'gala', 'Яблоко', '🍏', 'Фрукты', 'Гала', 'https://utfs.io/f/apple.webp',
        '{"en": "https://utfs.io/f/apple-en.webp"}',
        '2 кг', true, now()),
      ('own', 'history', 'quince', NULL, 'Айва', '', 'Фрукты', NULL, NULL, NULL, NULL, false, now()),
      ('gone', 'history', NULL, NULL, 'Груша', '', 'Фрукты', NULL, NULL, NULL, NULL, false, now());`;

describe.skipIf(!url).each(COLUMNS)('$column', { timeout: 90_000 }, ({ column, migration }) => {
  const prefix = `history_proof_${randomUUID().slice(0, 8)}`;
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
  /** The column as the database describes it: nothing, or its type, NOT NULL and default. */
  const columnOf = async (client: Client) =>
    (
      await client.query({
        text: `SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)
          FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = 'list_history_items'::regclass AND a.attname = $1 AND NOT a.attisdropped`,
        values: [column],
        rowMode: 'array',
      })
    ).rows;
  const ADDED = [['boolean', true, 'false']];
  const marked = (state: State): State => ({
    ...state,
    list_history_items: state.list_history_items.map((row) => ({ ...row, [column]: false })),
  });
  /** The file of the table and the transaction of each row: both change if a row is written again. */
  const writtenBy = async (client: Client) =>
    (
      await client.query(`
        SELECT id, xmin::text AS "writtenBy", pg_relation_filenode('list_history_items') AS file
        FROM list_history_items ORDER BY id`)
    ).rows;

  beforeAll(async () => {
    if (new URL(url!).hostname !== '127.0.0.1') {
      throw new Error('This fixture creates and drops databases: only a server on 127.0.0.1');
    }
    work = mkdtempSync(join(tmpdir(), 'history-proof-'));
    migrationsUpTo('before', (name) => name < migration);
    migrationsUpTo('after', (name) => name <= migration);
    server = new Client({ connectionString: url });
    await server.connect();
    expect((await server.query('SHOW server_version_num')).rows[0].server_version_num).toMatch(
      /^17/
    );

    old = await databases.create();
    await deploy(old, 'before');
    const client = await connect(old);
    await client.query(ROWS_OF_MASTER);
    if (column === 'variantWasVisible') {
      // A product mark on an old row cannot vouch for its unlinked variant.
      await client.query(`UPDATE list_history_items SET "productWasOwn" = true,
        "variantName" = 'Крупный' WHERE id = 'gone'`);
    }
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
    expect(await columnOf(await connect(database))).toEqual(ADDED);
  });

  it('leaves every row of master as it was, marked false, and writes none again', async () => {
    const database = await databases.create(old);
    const client = await connect(database);
    expect(await columnOf(client)).toEqual([]);
    const before = await stateOf(client);
    expect(before.list_history_items).toHaveLength(3);
    const written = await writtenBy(client);

    await deploy(database, 'after');

    expect(await columnOf(client)).toEqual(ADDED);
    expect(await stateOf(client)).toEqual(marked(before));
    expect(await writtenBy(client)).toEqual(written);
  });

  // The SQL-only PR runs this with the pre-deploy client. Apply all migrations here, since
  // the repository client will later read columns that did not exist at this migration.
  it('lets the present Prisma client write and read a history', async () => {
    const database = await databases.create(old);
    await deploy(database);
    const client = await connect(database);
    const prismaClient = new PrismaClient({ adapter: createPrismaPgAdapter(urlOf(database)) });
    try {
      // The nested create of POST /api/history.
      const created = await prismaClient.listHistory.create({
        data: {
          userId: 'anna',
          listId: 'list',
          listName: 'Список',
          completedAt: new Date(),
          items: {
            create: [
              {
                productId: 'apple',
                variantId: 'gala',
                productName: 'Яблоко',
                productEmoji: '🍏',
                categoryName: 'Фрукты',
                addedAt: new Date(),
              },
            ],
          },
        },
        include: { items: true },
      });
      const read = await prismaClient.listHistoryItem.findMany({
        where: { historyId: created.id },
      });
      expect(read).toEqual(created.items);
      const { rows } = await client.query(
        `SELECT id, "${column}" AS mark FROM list_history_items WHERE "historyId" = $1`,
        [created.id]
      );
      expect(rows).toEqual([{ id: created.items[0].id, mark: false }]);
    } finally {
      await prismaClient.$disconnect();
    }
  });

  it('a busy table fails the migration, which adds nothing and can be repeated', async () => {
    const database = await databases.create(old);
    const holder = await connect(database);
    const watcher = await connect(database);
    const before = await stateOf(watcher);
    // A plain read: the weakest lock that is in the way.
    await holder.query('BEGIN; LOCK TABLE list_history_items IN ACCESS SHARE MODE');

    let ended: Result | undefined;
    const attempt = prisma(database, ['deploy'], 'after').then((result) => (ended = result));
    for (;;) {
      const { rows } = await watcher.query(`
        SELECT mode FROM pg_locks WHERE NOT granted AND relation = 'list_history_items'::regclass`);
      if (rows.length > 0) {
        expect(rows).toEqual([{ mode: 'AccessExclusiveLock' }]);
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
    expect(await columnOf(watcher)).toEqual([]);
    expect(await stateOf(watcher)).toEqual(before);

    // The table is free again, but Prisma remembers the attempt until it is told that nothing was applied.
    await holder.query('COMMIT');
    const refused = await prisma(database, ['deploy'], 'after');
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('P3009');
    expect(await columnOf(watcher)).toEqual([]);

    const resolved = await prisma(database, ['resolve', '--rolled-back', migration], 'after');
    expect(resolved.status, resolved.output).toBe(0);
    await deploy(database, 'after');
    expect(await columnOf(watcher)).toEqual(ADDED);
    expect(await stateOf(watcher)).toEqual(marked(before));
  });
});
