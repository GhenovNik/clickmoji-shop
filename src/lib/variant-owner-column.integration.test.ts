// @vitest-environment node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disposableDatabases } from '@/test/disposable-databases';

// AGE-1980, PR A (FR-1, INV-1, AC-1): the owner of a product variant exists in the database only.
// Opt-in: INTEGRATION_DATABASE_URL names a database on 127.0.0.1 of a disposable PostgreSQL 17 server.
// That database is not read or written: the test makes databases of its own beside it and removes them, so
// the user needs CREATEDB. The dump case also needs the PostgreSQL 17 tools in PATH.
const url = process.env.INTEGRATION_DATABASE_URL;
const repo = process.cwd();
const MIGRATION = '20261225220000_add_variant_owner';

type Row = Record<string, unknown>;
type State = Record<string, Row[]>;
type Result = { status: number; output: string };

const run = (file: string, args: string[], env: Record<string, string>) =>
  new Promise<Result>((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: repo,
        env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: process.env.HOME, ...env },
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
          output: stdout + stderr,
        })
    );
  });

const PEOPLE_AND_CATALOGUE = `
  INSERT INTO users (id, email, name, "updatedAt") VALUES
    ('anna', 'anna@example.test', 'Анна', now()), ('boris', 'boris@example.test', 'Борис', now()),
    ('carl', 'carl@example.test', NULL, now());
  INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
    VALUES ('fruit', 'Фрукты', 'Fruit', '🍎', 1, now());
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "updatedAt") VALUES
    ('apple', 'Яблоко', 'Apple', '🍏', 'fruit', true, NULL, now()),
    ('quince', 'Айва', 'Quince', '', 'fruit', false, 'boris', now());
  INSERT INTO product_variants (id, name, "nameEn", "nameEs", emoji, "imageUrl", "localizedImages", "productId", "updatedAt") VALUES
    ('gala', 'Гала', 'Gala', 'Gala', '', 'https://utfs.io/f/gala.webp', '{"en": "https://utfs.io/f/gala-en.webp"}', 'apple', now()),
    ('fuji', 'Фуджи', 'Fuji', NULL, '🍎', NULL, NULL, 'apple', now()),
    ('ripe', 'Спелая', 'Ripe', NULL, '', NULL, NULL, 'quince', now());`;

// Rows of one person that name a variant, in every table that can.
const uses = (person: string, variant: string, name: string, tag: string) => `
  INSERT INTO lists (id, name, "userId", "updatedAt") VALUES ('list-${tag}', 'Список', '${person}', now());
  INSERT INTO items (id, note, "listId", "productId", "variantId", "updatedAt")
    VALUES ('item-${tag}', '2 кг', 'list-${tag}', 'apple', '${variant}', now()),
      ('plain-${tag}', NULL, 'list-${tag}', 'apple', NULL, now());
  INSERT INTO variant_favorites (id, "userId", "variantId", "usageCount", "updatedAt")
    VALUES ('star-${tag}', '${person}', '${variant}', 3, now());
  INSERT INTO list_histories (id, "listName", "userId", "listId")
    VALUES ('history-${tag}', 'Список', '${person}', 'list-${tag}');
  INSERT INTO list_history_items (id, "historyId", "productId", "variantId", "productName", "productEmoji",
      "categoryName", "variantName", "variantNameEn", "variantEmoji", "addedAt")
    VALUES ('bought-${tag}', 'history-${tag}', 'apple', '${variant}', 'Яблоко', '🍏', 'Фрукты', '${name}', 'Stored', '', now());`;

const ROWS_OF_MASTER = `${PEOPLE_AND_CATALOGUE}
  ${uses('anna', 'gala', 'Гала', 'anna')}
  ${uses('boris', 'fuji', 'Фуджи', 'boris')}
  INSERT INTO favorites (id, "userId", "productId", "usageCount", "updatedAt")
    VALUES ('fav-anna', 'anna', 'apple', 1, now()), ('fav-boris', 'boris', 'apple', 2, now());
  INSERT INTO families (id, name) VALUES ('fam', 'Семья');
  INSERT INTO family_members ("userId", "familyId") VALUES ('boris', 'fam'), ('carl', 'fam');
  INSERT INTO family_lists (id, "familyId", name, "authorId", "publishedAt", "updatedAt")
    VALUES ('fam-list', 'fam', 'Общий', 'boris', now(), now());
  INSERT INTO family_items (id, "listId", "productId", "variantId", "productName", "variantName", "variantNameEn", "addedById", "updatedAt")
    VALUES ('fam-item', 'fam-list', 'apple', 'gala', 'Яблоко', 'Гала', 'Gala', 'carl', now());`;

describe.skipIf(!url)('the owner of a product variant', { timeout: 90_000 }, () => {
  const prefix = `variant_owner_${randomUUID().slice(0, 8)}`;
  const clients: Client[] = [];
  let server: Client;
  const databases = disposableDatabases({ query: (sql) => server.query(sql) }, prefix);
  const createDatabase = databases.create;
  let work: string;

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
    run(
      process.execPath,
      [
        join(repo, 'node_modules/prisma/build/index.js'),
        'migrate',
        ...args,
        ...(folder ? ['--config', join(work, folder, 'prisma.config.mjs')] : []),
      ],
      { DATABASE_URL: urlOf(database), CHECKPOINT_DISABLE: '1' }
    );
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
  /** What the migration adds, as the database describes it. */
  async function objectsOf(client: Client) {
    const all = async (sql: string) => (await client.query({ text: sql, rowMode: 'array' })).rows;
    return {
      column:
        await all(`SELECT format_type(atttypid, atttypmod), attnotnull, atthasdef FROM pg_attribute
        WHERE attrelid = 'product_variants'::regclass AND attname = 'createdById' AND NOT attisdropped`),
      key: await all(`SELECT conname::text, pg_get_constraintdef(oid), convalidated FROM pg_constraint
        WHERE conrelid = 'product_variants'::regclass AND contype = 'f' AND confrelid = 'users'::regclass`),
      index:
        await all(`SELECT c.relname::text, pg_get_indexdef(i.indexrelid), i.indisvalid FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'product_variants'::regclass AND pg_get_indexdef(i.indexrelid) LIKE '%createdById%'`),
    };
  }
  const NOTHING = { column: [], key: [], index: [] };
  const ADDED = {
    column: [['text', false, false]],
    key: [
      [
        'product_variants_createdById_fkey',
        'FOREIGN KEY ("createdById") REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
        true,
      ],
    ],
    index: [
      [
        'product_variants_createdById_idx',
        'CREATE INDEX "product_variants_createdById_idx" ON public.product_variants USING btree ("createdById")',
        true,
      ],
    ],
  };
  const shared = (state: State): State => ({
    ...state,
    product_variants: state.product_variants.map((row) => ({ ...row, createdById: null })),
  });

  // The schema of `master` before this migration with rows in it, and the same after the migration.
  let old: string;
  let migrated: string;

  beforeAll(async () => {
    if (new URL(url!).hostname !== '127.0.0.1') {
      throw new Error('This fixture creates and drops databases: only a server on 127.0.0.1');
    }
    work = mkdtempSync(join(tmpdir(), 'variant-owner-'));
    migrationsUpTo('before', (name) => name < MIGRATION);
    migrationsUpTo('after', (name) => name <= MIGRATION);
    server = new Client({ connectionString: url });
    await server.connect();
    expect((await server.query('SHOW server_version_num')).rows[0].server_version_num).toMatch(
      /^17/
    );

    old = await createDatabase();
    await deploy(old, 'before');
    const client = await connect(old);
    await client.query(ROWS_OF_MASTER);
    await closeClients();
    migrated = await createDatabase(old);
    await deploy(migrated, 'after');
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
    const database = await createDatabase();
    await deploy(database);
    expect(await objectsOf(await connect(database))).toEqual(ADDED);
  });

  it('leaves every row of master as it was and every variant shared', async () => {
    const before = await connect(old);
    const after = await connect(migrated);
    expect(await objectsOf(before)).toEqual(NOTHING);
    expect(await objectsOf(after)).toEqual(ADDED);

    const state = await stateOf(before);
    for (const table of [
      'product_variants',
      'items',
      'favorites',
      'variant_favorites',
      'list_history_items',
      'family_items',
    ]) {
      expect(state[table].length, table).toBeGreaterThan(0);
    }
    expect(await stateOf(after)).toEqual(shared(state));
  });

  describe('with owned variants', () => {
    let db: Client;
    beforeEach(async () => {
      db = await connect(await createDatabase(migrated));
      // Boris uses a variant of Anna in every way. The service will not allow it; the database must cope.
      await db.query(`
        INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt") VALUES
          ('of-anna', 'Белое', 'White', '', 'apple', 'anna', now()),
          ('of-anna-2', 'Кислая', 'Sour', '', 'quince', 'anna', now()),
          ('of-boris', 'Белое', 'White', '', 'apple', 'boris', now());
        ${uses('boris', 'of-anna', 'Белое', 'of-anna')}
        INSERT INTO variant_favorites (id, "userId", "variantId", "updatedAt")
          VALUES ('star-own', 'boris', 'of-boris', now());
        INSERT INTO family_items (id, "listId", "productId", "variantId", "productName", "variantName", "variantNameEn", "addedById", "updatedAt")
          VALUES ('fam-of-anna', 'fam-list', 'apple', 'of-anna', 'Яблоко', 'Белое', 'White', 'boris', now()),
            ('fam-of-boris', 'fam-list', 'apple', 'of-boris', 'Яблоко', 'Белое', 'White', 'boris', now());`);
    });

    it('deleting a user deletes their variants and nothing of anybody else', async () => {
      const before = await stateOf(db);
      await db.query(`DELETE FROM users WHERE id = 'anna'`);

      const gone = ['of-anna', 'of-anna-2'];
      const without = (rows: Row[], ...ids: string[]) =>
        rows.filter((row) => !ids.includes(row.id as string));
      // The row stays with its stored names; only the reference is empty.
      const released = (rows: Row[]) =>
        rows.map((row) =>
          gone.includes(row.variantId as string) ? { ...row, variantId: null } : row
        );
      const byId = (state: State) =>
        Object.fromEntries(
          Object.entries(state).map(([table, rows]) => [
            table,
            Object.fromEntries(rows.map((row) => [String(row.id ?? row.userId), row])),
          ])
        );
      expect(byId(await stateOf(db))).toEqual(
        byId({
          ...before,
          users: without(before.users, 'anna'),
          product_variants: without(before.product_variants, ...gone),
          lists: without(before.lists, 'list-anna'),
          items: released(without(before.items, 'item-anna', 'plain-anna')),
          favorites: without(before.favorites, 'fav-anna'),
          variant_favorites: without(before.variant_favorites, 'star-anna', 'star-of-anna'),
          list_histories: without(before.list_histories, 'history-anna'),
          list_history_items: released(without(before.list_history_items, 'bought-anna')),
          family_items: released(before.family_items),
        })
      );
      const kept = await db.query(`
        SELECT (SELECT "variantId" FROM items WHERE id = 'item-of-anna') AS item, h."variantId" AS history,
          h."variantName" AS "historyName", f."variantId" AS family, f."variantName" AS "familyName"
        FROM list_history_items h, family_items f WHERE h.id = 'bought-of-anna' AND f.id = 'fam-of-anna'`);
      expect(kept.rows).toEqual([
        { item: null, history: null, historyName: 'Белое', family: null, familyName: 'Белое' },
      ]);
    });

    it('refuses an unknown owner', async () => {
      const before = await stateOf(db);
      const refusal = { code: '23503', constraint: 'product_variants_createdById_fkey' };
      await expect(
        db.query(`INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt")
          VALUES ('x', 'x', 'x', '', 'apple', 'nobody', now())`)
      ).rejects.toMatchObject(refusal);
      await expect(
        db.query(`UPDATE product_variants SET "createdById" = 'nobody' WHERE id = 'gala'`)
      ).rejects.toMatchObject(refusal);
      expect(await stateOf(db)).toEqual(before);
    });

    it('survives a dump and a restore of the present backup', async () => {
      const { rows } = await db.query('SELECT current_database() AS name');
      const target = await createDatabase();
      const { hostname, port, username, password } = new URL(url!);
      const env = {
        PGHOST: hostname,
        PGPORT: port || '5432',
        PGUSER: decodeURIComponent(username),
        PGPASSWORD: decodeURIComponent(password),
      };
      // The script of the backup itself, and the command of its check (which needs a container to run).
      const container = join(repo, 'scripts/backup/container');
      const dumped = await run('sh', [join(container, 'dump.sh')], {
        ...env,
        PGDATABASE: rows[0].name,
        BACKUP_WORK: work,
      });
      expect(dumped.status, dumped.output).toBe(0);
      const options = ['--no-owner', '--no-privileges', '--exit-on-error'];
      expect(readFileSync(join(container, 'verify.sh'), 'utf8')).toContain(
        `pg_restore $LOCAL ${options.join(' ')} -d restored "$WORK/dump.custom"`
      );
      const restored = await run(
        'pg_restore',
        [...options, '-d', target, join(work, 'dump.custom')],
        env
      );
      expect(restored.status, restored.output).toBe(0);

      const copy = await connect(target);
      expect(await objectsOf(copy)).toEqual(ADDED);
      expect(await stateOf(copy)).toEqual(await stateOf(db));
      const owners = await copy.query(
        `SELECT id, "createdById" AS owner FROM product_variants WHERE "createdById" IS NOT NULL ORDER BY id`
      );
      expect(owners.rows).toEqual([
        { id: 'of-anna', owner: 'anna' },
        { id: 'of-anna-2', owner: 'anna' },
        { id: 'of-boris', owner: 'boris' },
      ]);
    });
  });

  describe('while the tables are in use', () => {
    let database: string;
    let holder: Client;
    let watcher: Client;
    beforeEach(async () => {
      database = await createDatabase(old);
      holder = await connect(database);
      watcher = await connect(database);
    });

    /** The locks of the migration on the two tables, as soon as it waits for one of them. */
    async function locksOfWaiting(migration: Promise<Result>) {
      let ended: Result | undefined;
      void migration.then((result) => (ended = result));
      for (;;) {
        const { rows } = await watcher.query(`
          SELECT l.relation::regclass::text AS "table", l.mode, l.granted FROM pg_locks l
          WHERE l.relation IN ('users'::regclass, 'product_variants'::regclass)
            AND l.pid IN (SELECT pid FROM pg_locks WHERE NOT granted AND locktype = 'relation')
          ORDER BY l.granted DESC, 1, 2`);
        if (rows.some((lock) => !lock.granted)) return rows;
        if (ended) throw new Error(`The migration did not wait for a table: ${ended.output}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const USERS = { table: 'users', mode: 'ShareRowExclusiveLock' };
    const VARIANTS = { table: 'product_variants', mode: 'AccessExclusiveLock' };

    it.each([
      // Any write of a user, and any read of a variant: the weakest locks that are in the way.
      ['users', 'ROW EXCLUSIVE', [{ ...USERS, granted: false }]],
      [
        'product_variants',
        'ACCESS SHARE',
        [
          { ...USERS, granted: true },
          { ...VARIANTS, granted: false },
        ],
      ],
    ])('a busy %s fails the migration and adds nothing', async (table, mode, locks) => {
      const before = await stateOf(watcher);
      await holder.query(`BEGIN; LOCK TABLE ${table} IN ${mode} MODE`);
      const attempt = prisma(database, ['deploy'], 'after');
      // `users` first: while it is busy, nothing is asked of the variants.
      expect(await locksOfWaiting(attempt)).toEqual(locks);
      const waiting = Date.now();
      const failed = await attempt;
      const waited = Date.now() - waiting;
      expect(waited).toBeGreaterThan(4_000);
      expect(waited).toBeLessThan(10_000);
      expect(failed.status).toBe(1);
      // Prisma hides the lock timeout behind the next statement that it sends itself.
      expect(failed.output).toContain('current transaction is aborted');
      expect(await objectsOf(watcher)).toEqual(NOTHING);
      expect(await stateOf(watcher)).toEqual(before);

      // The table is free again, but Prisma remembers the attempt until it is told that nothing was applied.
      await holder.query('COMMIT');
      const refused = await prisma(database, ['deploy'], 'after');
      expect(refused.status).toBe(1);
      expect(refused.output).toContain('P3009');
      expect(await objectsOf(watcher)).toEqual(NOTHING);

      const resolved = await prisma(database, ['resolve', '--rolled-back', MIGRATION], 'after');
      expect(resolved.status, resolved.output).toBe(0);
      await deploy(database, 'after');
      expect(await objectsOf(watcher)).toEqual(ADDED);
      expect(await stateOf(watcher)).toEqual(shared(before));
    });

    it('lets a request that has a user finish with the variants, and then goes on', async () => {
      const before = await stateOf(watcher);
      await holder.query(`BEGIN; UPDATE users SET name = 'Аня' WHERE id = 'anna'`);
      const migration = prisma(database, ['deploy'], 'after');
      expect(await locksOfWaiting(migration)).toEqual([{ ...USERS, granted: false }]);
      // In the opposite order the migration would hold the variants here, and the two would wait for each other.
      await holder.query(`SET LOCAL lock_timeout = '1s'`);
      await holder.query(`UPDATE product_variants SET emoji = '🍐' WHERE id = 'gala'`);
      await holder.query('COMMIT');
      const { status, output } = await migration;
      expect(status, output).toBe(0);
      expect(await objectsOf(watcher)).toEqual(ADDED);
      const written = (rows: Row[], id: string, change: Row) =>
        rows.map((row) => (row.id === id ? { ...row, ...change } : row));
      const byId = (rows: Row[]) => Object.fromEntries(rows.map((row) => [row.id, row]));
      const after = await stateOf(watcher);
      expect({
        ...after,
        users: byId(after.users),
        product_variants: byId(after.product_variants),
      }).toEqual({
        ...before,
        users: byId(written(before.users, 'anna', { name: 'Аня' })),
        product_variants: byId(written(shared(before).product_variants, 'gala', { emoji: '🍐' })),
      });
    });
  });
});
