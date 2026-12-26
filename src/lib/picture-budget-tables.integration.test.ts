// @vitest-environment node
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanUp, disposableRole } from '@/test/disposable-cleanup';
import { disposableDatabases } from '@/test/disposable-databases';
import {
  check,
  CONFIRMED,
  NOT_PROVEN,
  readIdentity,
} from '../../scripts/lib/production-identity.mjs';

// AGE-2098, PR A (FR-7, FR-21, FR-22, INV-4): the account of picture calls exists in the database only.
// Opt-in: INTEGRATION_DATABASE_URL names a database on 127.0.0.1 of a disposable PostgreSQL 17 server.
// That database is not read or written: the test makes databases and one role of its own beside it and
// removes them, so the user is a superuser. The PostgreSQL 17 tools are in PATH: the copies are made
// with the real pg_dump and restored also into a second cluster, which the test starts and removes.
const url = process.env.INTEGRATION_DATABASE_URL;
const repo = process.cwd();
const MIGRATION = '20261225230000_add_picture_budget';
const PASSWORD = 'Password123';

const NOT_OPENED = 'paid AI is not opened for this database';
const FENCED = 'paid AI is closed for a writer that does not record its calls';
const TABLES = [
  'image_ai_call_place',
  'image_ai_calls',
  'personal_emoji_attempts',
  'personal_emoji_drafts',
  'personal_emojis',
];
const MONTH = '2026-12-01';
const NEXT_MONTH = '2027-01-01';

type Row = Record<string, unknown>;
type State = Record<string, Row[]>;
type Result = { status: number; output: string };

const run = (file: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<Result>((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: repo,
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LC_ALL: 'C',
          ...env,
        },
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
async function succeeds(file: string, args: string[], env?: Record<string, string>) {
  const result = await run(file, args, env);
  expect(result.status, `${file}: ${result.output}`).toBe(0);
  return result.output;
}
const hashOf = (userId: string) => createHash('sha256').update(userId).digest('hex');

const ROWS_OF_MASTER = `
  INSERT INTO users (id, email, name, "updatedAt") VALUES
    ('anna', 'anna@example.test', 'Анна', now()), ('boris', 'boris@example.test', NULL, now());
  INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
    VALUES ('fruit', 'Фрукты', 'Fruit', '🍎', 1, now());
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "updatedAt") VALUES
    ('apple', 'Яблоко', 'Apple', '🍏', 'fruit', true, NULL, now()),
    ('quince', 'Айва', 'Quince', '', 'fruit', false, 'anna', now());
  INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt") VALUES
    ('gala', 'Гала', 'Gala', '', 'apple', NULL, now()), ('white', 'Белое', 'White', '', 'apple', 'anna', now());
  INSERT INTO lists (id, name, "userId", "updatedAt") VALUES ('list', 'Список', 'anna', now());
  INSERT INTO items (id, note, "listId", "productId", "updatedAt") VALUES ('item', '2 кг', 'list', 'apple', now());
  INSERT INTO families (id, name) VALUES ('fam', 'Семья');
  INSERT INTO family_members ("userId", "familyId") VALUES ('boris', 'fam');
  INSERT INTO ai_usage_counters ("userId", "windowStart", count, "updatedAt") VALUES ('anna', '2026-12-24', 3, now());
  INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd", "spentMicroUsd")
    VALUES ('2026-11-01', 0, 1234567), ('${MONTH}', 40000, 2283777);`;

describe.skipIf(!url)('the tables of the picture budget', { timeout: 60_000 }, () => {
  const prefix = `picture_budget_${randomUUID().slice(0, 8)}`;
  const clients: Client[] = [];
  let server: Client;
  const owner = { query: (sql: string) => server.query(sql) };
  const databases = disposableDatabases(owner, prefix);
  const siteRole = disposableRole(owner, `${prefix}_site`);
  const strangerRole = disposableRole(owner, `${prefix}_stranger`);
  // Set only once mkdtemp has made this folder. The second cluster is inside it.
  let work: string | undefined;
  const inWork = (...path: string[]) => {
    if (!work) throw new Error('The folder of this run was not made');
    return join(work, ...path);
  };
  // `master` before this migration with rows in it, the same after it, and an empty one after it.
  let old: string;
  let filled: string;
  let empty: string;

  const urlOf = (database: string, user?: string) => {
    const parsed = new URL(url!);
    parsed.pathname = `/${database}`;
    if (user) parsed.username = user;
    return parsed.href;
  };
  async function open(connectionString: string) {
    const client = new Client({ connectionString });
    // A stopped server of this test must not end the process.
    client.on('error', () => {});
    await client.connect();
    clients.push(client);
    return client;
  }
  const connect = (database: string) => open(urlOf(database));
  // A database with an open connection cannot be a template.
  const closeClients = async () => {
    const closed = await Promise.allSettled(clients.splice(0).map((client) => client.end()));
    const causes = closed.flatMap((end) => (end.status === 'rejected' ? [end.reason] : []));
    if (causes.length > 0) throw new AggregateError(causes, `Not closed: ${causes.join(', ')}`);
  };

  const createDatabase = (template = 'template0') => databases.create(template);
  /** A clone has another OID, so it is a closed copy. This opens it, as `allow` will do. */
  async function opened(template = filled) {
    const database = await createDatabase(template);
    const client = await connect(database);
    await client.query('UPDATE image_ai_call_place SET "openedFor" = ai_database_identity()');
    return { database, client };
  }

  // The command of the Production workflow, limited to a part of the migrations, so that the result stays
  // the same when later ones are added.
  const migrate = (database: string, args: string[], folder: string) =>
    run(
      process.execPath,
      [
        join(repo, 'node_modules/prisma/build/index.js'),
        'migrate',
        ...args,
        '--config',
        inWork(folder, 'prisma.config.mjs'),
      ],
      { DATABASE_URL: urlOf(database), CHECKPOINT_DISABLE: '1' }
    );
  async function deploy(database: string, folder: string) {
    const result = await migrate(database, ['deploy'], folder);
    expect(result.status, result.output).toBe(0);
  }
  function migrationsUpTo(folder: string, wanted: (name: string) => boolean) {
    const from = join(repo, 'prisma/migrations');
    const to = inWork(folder, 'migrations');
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      if (name === 'migration_lock.toml' || wanted(name)) {
        cpSync(join(from, name), join(to, name), { recursive: true });
      }
    }
    writeFileSync(
      inWork(folder, 'prisma.config.mjs'),
      `export default { schema: ${JSON.stringify(join(repo, 'prisma/schema.prisma'))},
        migrations: { path: ${JSON.stringify(to)} }, datasource: { url: process.env.DATABASE_URL } };\n`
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
        `SELECT to_jsonb(t) AS row FROM public."${name}" t ORDER BY to_jsonb(t)::text COLLATE "C"`
      );
      state[name] = rows.rows.map(({ row }) => row);
    }
    return state;
  }
  const oldTables = (state: State) =>
    Object.fromEntries(Object.entries(state).filter(([name]) => !TABLES.includes(name)));

  const inTransaction = (sql: string) => `BEGIN; ${sql}; COMMIT`;
  /** The transaction commits. */
  const passes = (client: Client, sql: string) => client.query(inTransaction(sql));
  /** The transaction is refused for this reason and has changed no row of any table. */
  async function refuses(client: Client, sql: string, reason: string) {
    const before = await stateOf(client);
    const message = await client.query(inTransaction(sql)).then(
      () => 'NOT REFUSED',
      (error: Error) => error.message
    );
    await client.query('ROLLBACK');
    expect(message, sql).toContain(reason);
    expect(await stateOf(client), sql).toEqual(before);
  }
  /** Waits until this many sessions of the database wait for a lock; never for a time. */
  async function waitForLocks(database: string, expected: number) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { rows } = await server.query(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [database]
      );
      if (rows[0].waiting === expected) return;
      if (Date.now() > deadline)
        throw new Error(`${rows[0].waiting} sessions wait, not ${expected}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  const outcome = (promise: Promise<unknown>) =>
    promise.then(
      () => 'passed',
      (error: Error) => error.message
    );

  // The statement of reserveMonthlyAiBudget and the one of reconcileMonthlyAiBudget.
  const reserve = (month = MONTH, amount = 40_000, limit = 10_000_000) => `
    INSERT INTO public.ai_monthly_budgets ("monthStart", "reservedMicroUsd", "spentMicroUsd", "updatedAt")
    VALUES ('${month}', ${amount}, 0, NOW())
    ON CONFLICT ("monthStart") DO UPDATE
      SET "reservedMicroUsd" = ai_monthly_budgets."reservedMicroUsd" + ${amount}, "updatedAt" = NOW()
      WHERE ai_monthly_budgets."spentMicroUsd" + ai_monthly_budgets."reservedMicroUsd" + ${amount} <= ${limit}
    RETURNING "reservedMicroUsd"`;
  const settle = (month = MONTH, amount = 40_000, actual = 100) => `
    UPDATE public.ai_monthly_budgets
    SET "reservedMicroUsd" = "reservedMicroUsd" - ${amount}, "spentMicroUsd" = "spentMicroUsd" + ${actual}
    WHERE "monthStart" = '${month}' AND "reservedMicroUsd" >= ${amount}
    RETURNING "reservedMicroUsd"`;

  // A call as PR C takes it: the row of the record and, for a personal picture, the attempt.
  const callRow = (id: string, number: number, values: Row = {}) => {
    const row: Row = {
      callId: id,
      number,
      monthStart: MONTH,
      kind: 'other',
      reservedMicroUsd: 1000,
      state: 'open',
      ...values,
    };
    const text = (value: unknown) => (value === null ? 'NULL' : `'${String(value)}'`);
    return `INSERT INTO image_ai_calls (${Object.keys(row)
      .map((name) => `"${name}"`)
      .join(', ')}) VALUES (${Object.values(row).map(text).join(', ')})`;
  };
  const attemptRow = (id: string, userId: string) =>
    `INSERT INTO personal_emoji_attempts (id, "userId", "requestDigest", "monthStart", outcome)
     VALUES ('${id}', '${userId}', '${hashOf(id)}', '${MONTH}', 'running')`;
  const personal = (id: string, number: number, userId: string) =>
    `${callRow(id, number, { kind: 'personal', ownerHash: hashOf(userId) })}; ${attemptRow(id, userId)}`;
  const change = (id: string, set: string) =>
    `UPDATE image_ai_calls SET ${set} WHERE "callId" = '${id}'`;
  const record = (id: string, state: string, amount: number) =>
    change(id, `state = '${state}', "recordedMicroUsd" = ${amount}, "finishedAt" = now()`);
  const spend = (amount: number) =>
    `INSERT INTO ai_monthly_budgets ("monthStart", "spentMicroUsd") VALUES ('${MONTH}', ${amount})
     ON CONFLICT ("monthStart") DO UPDATE SET "spentMicroUsd" = ai_monthly_budgets."spentMicroUsd" + ${amount}`;
  const callOf = async (client: Client, id: string) =>
    (
      await client.query(
        `SELECT state, "recordedMicroUsd"::int AS recorded, "accountDeleted" FROM image_ai_calls WHERE "callId" = $1`,
        [id]
      )
    ).rows[0];

  beforeAll(async () => {
    if (new URL(url!).hostname !== '127.0.0.1') {
      throw new Error('This fixture creates and drops databases: only a server on 127.0.0.1');
    }
    // Short, because the path of a socket is limited to about 100 characters.
    work = mkdtempSync('/tmp/cm-picture-');
    migrationsUpTo('before', (name) => name < MIGRATION);
    migrationsUpTo('after', (name) => name <= MIGRATION);
    server = new Client({ connectionString: url });
    // A lost connection must not end the process before the cleanup; each later query reports it.
    server.on('error', () => {});
    await server.connect();
    const version = await server.query('SHOW server_version_num');
    expect(version.rows[0].server_version_num).toMatch(/^17/);

    old = await createDatabase();
    await deploy(old, 'before');
    await (await connect(old)).query(ROWS_OF_MASTER);
    await closeClients();
    filled = await createDatabase(old);
    empty = await createDatabase();
    await Promise.all([deploy(filled, 'after'), deploy(empty, 'after')]);
  }, 120_000);

  afterEach(async () => {
    await closeClients();
  });

  /** Of the second cluster. It stands in the folder of this run, so it is ours. */
  const control = (action: string) =>
    succeeds('pg_ctl', [
      ...['-D', inWork('cluster'), '-w', '-m', 'fast', '-l', inWork('cluster.log')],
      ...['-o', `-c listen_addresses='' -c unix_socket_directories=${inWork('socket')}`],
      action,
    ]);
  const clusterRuns = () => work !== undefined && existsSync(inWork('cluster/postmaster.pid'));

  // Runs also after a setup that failed half way, and each step also after one that failed.
  afterAll(async () => {
    await cleanUp({
      clients: closeClients,
      databases: () => databases.removeAll(),
      // After the databases, which hold its rights.
      role: () => siteRole.remove(),
      stranger: () => strangerRole.remove(),
      cluster: () => (clusterRuns() ? control('stop') : undefined),
      folder: () => {
        if (clusterRuns()) throw new Error(`${work} is left, because its cluster still runs`);
        if (work) rmSync(work, { recursive: true, force: true });
      },
      connection: () => server?.end(),
    });
  }, 60_000);

  describe('the migration', () => {
    /** Everything the catalogue says about the tables, without their triggers. */
    const describeTables = async (client: Client, wanted: string) => {
      const all = async (sql: string) => (await client.query({ text: sql, rowMode: 'array' })).rows;
      return {
        columns:
          await all(`SELECT c.relname::text, a.attname::text, format_type(a.atttypid, a.atttypmod), a.attnotnull,
            pg_get_expr(d.adbin, d.adrelid), a.attacl::text
          FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
            LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND ${wanted}
          ORDER BY c.relname COLLATE "C", a.attnum`),
        constraints: await all(`SELECT c.relname::text, o.conname::text, pg_get_constraintdef(o.oid)
          FROM pg_constraint o JOIN pg_class c ON c.oid = o.conrelid
          WHERE o.contype <> 't' AND c.relnamespace = 'public'::regnamespace AND ${wanted}
          ORDER BY 1, o.conname COLLATE "C"`),
        indexes: await all(`SELECT pg_get_indexdef(i.indexrelid)
          FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
          WHERE c.relnamespace = 'public'::regnamespace AND ${wanted} ORDER BY 1`),
        privileges: await all(`SELECT c.relname::text, c.relacl::text FROM pg_class c
          WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND ${wanted} ORDER BY 1`),
      };
    };
    const NEW = `c.relname IN (${TABLES.map((name) => `'${name}'`).join(', ')})`;

    it('adds five tables and one row on an empty database', async () => {
      const client = await connect(empty);
      const state = await stateOf(client);
      expect(Object.keys(state)).toEqual(expect.arrayContaining(TABLES));
      const system = await client.query(
        'SELECT system_identifier::text AS id FROM pg_control_system()'
      );
      const oid = await client.query(
        'SELECT oid FROM pg_database WHERE datname = current_database()'
      );
      expect(state.image_ai_call_place).toEqual([
        {
          id: 1,
          callId: null,
          expiresAt: null,
          acceptFrom: null,
          fenced: false,
          openedFor: `${system.rows[0].id}/${oid.rows[0].oid}/`,
          updatedAt: expect.any(String),
        },
      ]);
      for (const name of TABLES.slice(1)) expect(state[name], name).toEqual([]);
    });

    it('leaves the rows, the columns and the privileges of master as they were', async () => {
      const before = await connect(old);
      const after = await connect(filled);
      const state = await stateOf(before);
      expect(state.ai_monthly_budgets).toHaveLength(2);
      expect(Object.keys(state).filter((name) => TABLES.includes(name))).toEqual([]);
      const migrated = await stateOf(after);
      expect(Object.keys(migrated)).toHaveLength(Object.keys(state).length + 5);
      expect(oldTables(migrated)).toEqual(state);
      expect(migrated.image_ai_call_place).toHaveLength(1);
      expect(await describeTables(after, `NOT ${NEW}`)).toEqual(
        await describeTables(before, 'true')
      );
      // The only addition to an existing table. The triggers of foreign keys are internal ones.
      const triggers = `SELECT c.relname::text AS "table", t.tgname::text AS name FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND NOT ${NEW} ORDER BY 1, 2`;
      const added = (await after.query(triggers)).rows.filter(({ table }) =>
        table.startsWith('ai_')
      );
      expect(added.map(({ table, name }) => `${table}.${name}`)).toEqual([
        'ai_monthly_budgets.guard_ai_monthly_budget',
        'ai_monthly_budgets.guard_ai_monthly_budget_truncate',
      ]);
      expect((await after.query(triggers)).rows.length).toBe(
        (await before.query(triggers)).rows.length + 2
      );
    });

    it('has exactly the columns, the keys and the indexes of FR-7', async () => {
      const { columns, constraints, indexes } = await describeTables(await connect(empty), NEW);
      const short = (type: string) => type.replace('timestamp(3) without time zone', 'timestamp');
      const listed: Record<string, string[]> = {};
      for (const [table, name, type, required, value] of columns as string[][]) {
        const text = `${name} ${short(type)}${required ? '' : ' null'}${value === null ? '' : ` = ${value}`}`;
        (listed[table] ??= []).push(text);
      }
      const created = 'createdAt timestamp = CURRENT_TIMESTAMP';
      expect(listed).toEqual({
        personal_emojis: ['token text', 'userId text', 'productId text', 'bytes bytea', created],
        personal_emoji_drafts: [
          'userId text',
          'token text',
          'name text',
          'source text',
          'bytes bytea',
          created,
          'expiresAt timestamp',
        ],
        personal_emoji_attempts: [
          'id text',
          'userId text',
          'requestDigest text',
          'monthStart timestamp',
          'outcome text',
          created,
          'finishedAt timestamp null',
          'token text null',
          'savedAt timestamp null',
        ],
        image_ai_calls: [
          'callId text',
          'number integer',
          'monthStart timestamp',
          'kind text',
          'reservedMicroUsd bigint',
          'recordedMicroUsd bigint null',
          'state text',
          'ownerHash text null',
          'accountDeleted boolean = false',
          created,
          'finishedAt timestamp null',
        ],
        image_ai_call_place: [
          'id integer',
          'callId text null',
          'expiresAt timestamp null',
          'acceptFrom timestamp null',
          'fenced boolean = false',
          'openedFor text null',
          'updatedAt timestamp = CURRENT_TIMESTAMP',
        ],
      });
      const keys = (constraints as string[][]).filter(([, , text]) => !text.startsWith('CHECK'));
      const user =
        'FOREIGN KEY ("userId") REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE';
      expect(keys.map(([table, , text]) => `${table}: ${text}`).sort()).toEqual(
        [
          'image_ai_call_place: PRIMARY KEY (id)',
          'image_ai_calls: PRIMARY KEY ("callId")',
          'personal_emoji_attempts: PRIMARY KEY (id)',
          `personal_emoji_attempts: ${user}`,
          'personal_emoji_drafts: PRIMARY KEY ("userId")',
          `personal_emoji_drafts: ${user}`,
          'personal_emojis: PRIMARY KEY (token)',
          `personal_emojis: ${user}`,
          'personal_emojis: FOREIGN KEY ("productId") REFERENCES products(id) ON UPDATE CASCADE ON DELETE CASCADE',
        ].sort()
      );
      expect(
        (indexes as string[][])
          .map(([text]) => text.replace(/INDEX .* ON public\./, 'ON ').replace(' USING btree', ''))
          .filter(
            (text) =>
              !/_place|calls \("callId"\)|attempts \(id\)|drafts \("userId"\)|emojis \(token\)/.test(
                text
              )
          )
          .sort()
      ).toEqual([
        'CREATE ON image_ai_calls ("monthStart", kind)',
        'CREATE ON personal_emoji_attempts ("userId", "monthStart")',
        'CREATE ON personal_emoji_drafts ("expiresAt")',
        'CREATE ON personal_emojis ("userId")',
        'CREATE UNIQUE ON image_ai_calls (number)',
        'CREATE UNIQUE ON personal_emoji_drafts (token)',
        'CREATE UNIQUE ON personal_emojis ("productId")',
      ]);
    });

    it('gives up behind a running writer, adds nothing, and works afterwards', async () => {
      const database = await createDatabase(old);
      const writer = await connect(database);
      const before = await stateOf(writer);
      await writer.query('BEGIN');
      await writer.query(
        `UPDATE ai_monthly_budgets SET "updatedAt" = now() WHERE "monthStart" = '${MONTH}'`
      );
      const started = Date.now();
      const migrating = migrate(database, ['deploy'], 'after');
      // Prisma does not print the reason, so the wait is seen here and ends while the writer still runs.
      await waitForLocks(database, 1);
      const result = await migrating;
      expect(result.status, result.output).not.toBe(0);
      expect(Date.now() - started).toBeLessThan(20_000);
      await writer.query('ROLLBACK');
      expect(await stateOf(writer)).toEqual(before);

      const resolved = await migrate(database, ['resolve', '--rolled-back', MIGRATION], 'after');
      expect(resolved.status, resolved.output).toBe(0);
      await deploy(database, 'after');
      expect((await stateOf(writer)).image_ai_call_place).toHaveLength(1);
    });
  });

  describe('the reservations of ai_monthly_budgets', () => {
    let db: Client;
    let database: string;
    beforeEach(async () => {
      ({ client: db, database } = await opened());
    });
    const place = (set: string) => db.query(`UPDATE image_ai_call_place SET ${set}`);
    const reserved = async (month = MONTH) =>
      (
        await db.query(
          `SELECT "reservedMicroUsd"::int AS amount FROM ai_monthly_budgets WHERE "monthStart" = $1`,
          [month]
        )
      ).rows[0]?.amount;

    it('pass in the database that the place names, for this month and for a new one', async () => {
      await db.query(reserve());
      await db.query(reserve(NEXT_MONTH));
      expect([await reserved(), await reserved(NEXT_MONTH)]).toEqual([80_000, 40_000]);
    });

    const closed: [string, string][] = [
      ['names another database', `UPDATE image_ai_call_place SET "openedFor" = "openedFor" || 'x'`],
      ['names no database', 'UPDATE image_ai_call_place SET "openedFor" = NULL'],
      [
        'is missing',
        `ALTER TABLE image_ai_call_place DISABLE TRIGGER USER; DELETE FROM image_ai_call_place;
         ALTER TABLE image_ai_call_place ENABLE TRIGGER USER`,
      ],
    ];
    it.each(closed)('are refused when the place %s, and lowering passes', async (_name, sql) => {
      await db.query(sql);
      await refuses(db, reserve(), NOT_OPENED);
      await refuses(db, reserve(NEXT_MONTH), NOT_OPENED);
      await refuses(db, `SET LOCAL clickmoji.ai_writer = '1'; ${reserve()}`, NOT_OPENED);
      const lowered = await db.query(settle());
      expect(lowered.rows).toEqual([{ reservedMicroUsd: '0' }]);
    });

    it('are judged by the real rise of an upsert', async () => {
      await place('"openedFor" = NULL');
      const upsert = (amount: number, action: string) =>
        `INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd") VALUES ('${MONTH}', ${amount})
         ON CONFLICT ("monthStart") ${action}`;
      const take = 'DO UPDATE SET "reservedMicroUsd" = EXCLUDED."reservedMicroUsd"';
      // No rise, though the row that was offered has a reservation. An exhausted month stays «exhausted».
      expect((await db.query(reserve(MONTH, 40_000, 100))).rows).toEqual([]);
      await db.query(upsert(99_000, 'DO NOTHING'));
      await db.query(upsert(40_000, take));
      await db.query(upsert(30_000, take));
      expect(await reserved()).toBe(30_000);
      await refuses(db, upsert(30_001, take), NOT_OPENED);
      await refuses(db, upsert(1, 'DO UPDATE SET "reservedMicroUsd" = 30001'), NOT_OPENED);
      // A month without a reservation is no rise, one that gets it with another date is.
      await db.query(`INSERT INTO ai_monthly_budgets ("monthStart") VALUES ('${NEXT_MONTH}')`);
      await refuses(
        db,
        `UPDATE ai_monthly_budgets SET "monthStart" = '2027-02-01' WHERE "monthStart" = '${MONTH}'`,
        NOT_OPENED
      );
    });

    it('need the mark of the transaction once the place is fenced', async () => {
      const mark = `SELECT set_config('clickmoji.ai_writer', '1', true)`;
      await place('fenced = true');
      await refuses(db, reserve(), FENCED);
      await refuses(db, reserve(NEXT_MONTH), FENCED);
      await passes(db, `${mark}; ${reserve()}; ${reserve(NEXT_MONTH)}`);
      expect([await reserved(), await reserved(NEXT_MONTH)]).toEqual([80_000, 40_000]);
      // The same connection: the setting is now an empty string, not null.
      await refuses(db, reserve(), FENCED);
      await db.query(settle());
      expect(await reserved()).toBe(40_000);
    });

    it('are refused above READ COMMITTED, where the state of the place may be old', async () => {
      for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
        await refuses(
          db,
          `SET TRANSACTION ISOLATION LEVEL ${level}; ${reserve()}`,
          'READ COMMITTED'
        );
        await passes(db, `SET TRANSACTION ISOLATION LEVEL ${level}; ${settle(MONTH, 10_000)}`);
      }
    });

    it('do not slip past a command that locks the table, as open, stop and allow will', async () => {
      const [first, command, second] = [
        await connect(database),
        await connect(database),
        await connect(database),
      ];
      await first.query('BEGIN');
      await first.query(reserve());
      await command.query('BEGIN');
      const locked = command.query('LOCK TABLE ai_monthly_budgets IN SHARE ROW EXCLUSIVE MODE');
      await waitForLocks(database, 1);
      await first.query('COMMIT');
      await locked;
      await command.query('UPDATE image_ai_call_place SET "openedFor" = NULL');
      const late = outcome(second.query(reserve()));
      await waitForLocks(database, 1);
      await command.query('COMMIT');
      expect(await late).toContain(NOT_OPENED);
      expect(await reserved()).toBe(80_000);
    });

    it('go on for a role that has no right to the new tables', async () => {
      const site = await siteRole.create();
      await db.query(`GRANT USAGE ON SCHEMA public TO ${site};
        GRANT SELECT, INSERT, UPDATE, DELETE ON users, ai_monthly_budgets TO ${site}`);
      await passes(db, personal('p1', 1, 'anna'));
      const client = await open(urlOf(database, site));
      await expect(client.query('SELECT FROM image_ai_call_place')).rejects.toThrow('permission');
      await client.query(reserve());
      await client.query(settle());
      expect(await reserved()).toBe(40_000);
      await db.query(`UPDATE products SET "createdById" = NULL`);
      await client.query(`DELETE FROM users WHERE id = 'anna'`);
      expect(await callOf(db, 'p1')).toMatchObject({ accountDeleted: true });
      await place('"openedFor" = NULL');
      await expect(client.query(reserve())).rejects.toThrow(NOT_OPENED);
    });
  });

  describe('the record', () => {
    let db: Client;
    let database: string;
    beforeEach(async () => {
      ({ client: db, database } = await opened());
      await db.query(spend(1_000_000));
    });

    it('goes from open to an end, and from there only to a higher proven cost', async () => {
      await passes(db, callRow('settled', 1));
      await passes(db, callRow('unknown', 2));
      await passes(db, callRow('cancelled', 3));
      await passes(db, callRow('above', 4));
      await passes(db, record('settled', 'settled', 300));
      await passes(db, record('unknown', 'unknown', 1000));
      await passes(db, record('cancelled', 'cancelled', 0));
      // The reported usage may be above the reservation.
      await passes(db, record('above', 'settled', 1500));
      expect(await callOf(db, 'settled')).toMatchObject({ state: 'settled', recorded: 300 });
      expect(await callOf(db, 'unknown')).toMatchObject({ state: 'unknown', recorded: 1000 });
      expect(await callOf(db, 'cancelled')).toMatchObject({ state: 'cancelled', recorded: 0 });
      await refuses(db, record('settled', 'unknown', 1000), 'cannot go from settled');
      await passes(db, record('settled', 'settled', 301));
      await passes(db, record('unknown', 'settled', 1001));
      expect(await callOf(db, 'settled')).toMatchObject({ state: 'settled', recorded: 301 });
      expect(await callOf(db, 'unknown')).toMatchObject({ state: 'settled', recorded: 1001 });
      // A repeated write of the same values is no change.
      await passes(db, change('settled', 'state = state'));
    });

    it('begins only as open', async () => {
      const values: [Row, string][] = [
        [{ state: 'settled', recordedMicroUsd: 5 }, 'begins as open'],
        [{ state: 'unknown', recordedMicroUsd: 1000 }, 'begins as open'],
        [{ state: 'cancelled', recordedMicroUsd: 0 }, 'begins as open'],
        [{ finishedAt: '2026-12-25' }, 'begins as open'],
        [{ kind: 'personal', ownerHash: hashOf('gone'), accountDeleted: true }, 'begins as open'],
        [{ recordedMicroUsd: 5 }, 'image_ai_calls_open_check'],
      ];
      for (const [value, reason] of values) await refuses(db, callRow('x', 1, value), reason);
    });

    it('refuses the amounts that a state does not have', async () => {
      await passes(db, callRow('x', 1));
      await refuses(db, change('x', `state = 'settled'`), 'image_ai_calls_open_check');
      await refuses(db, record('x', 'unknown', 999), 'image_ai_calls_unknown_check');
      await refuses(db, record('x', 'unknown', 1001), 'image_ai_calls_unknown_check');
      await refuses(db, record('x', 'cancelled', 1), 'image_ai_calls_cancelled_check');
      await refuses(db, record('x', 'settled', -1), 'image_ai_calls_not_negative_check');
      await refuses(db, change('x', '"finishedAt" = now()'), 'from open to open');
    });

    it('refuses every other step from an end', async () => {
      await passes(db, callRow('settled', 1));
      await passes(db, callRow('unknown', 2));
      await passes(db, callRow('cancelled', 3));
      await passes(db, record('settled', 'settled', 1000));
      await passes(db, record('unknown', 'unknown', 1000));
      await passes(db, record('cancelled', 'cancelled', 0));
      for (const id of ['settled', 'unknown', 'cancelled']) {
        const from = `cannot go from ${id}`;
        await refuses(db, change(id, `state = 'open', "recordedMicroUsd" = NULL`), from);
        // Lowered, and the end or the cost taken for another reason.
        for (const [state, amount] of [
          ['settled', 999],
          ['settled', id === 'cancelled' ? 0 : 1000],
          ['unknown', 1000],
          ['cancelled', 0],
        ] as const) {
          await refuses(
            db,
            `${change(id, `state = '${state}', "recordedMicroUsd" = ${amount}, "finishedAt" = '2030-01-01'`)}`,
            from
          );
        }
        await refuses(db, change(id, '"finishedAt" = NULL'), from);
      }
      await refuses(db, record('cancelled', 'settled', 5), 'cannot go from cancelled');
    });

    it('never changes what a call was taken with', async () => {
      await passes(db, personal('p', 1, 'anna'));
      await passes(db, callRow('o', 2));
      for (const set of [
        `"callId" = 'q'`,
        'number = 3',
        `"monthStart" = '${NEXT_MONTH}'`,
        `kind = 'personal'`,
        '"reservedMicroUsd" = 999',
        '"reservedMicroUsd" = 1001',
        `"createdAt" = '2026-01-01'`,
      ]) {
        await refuses(db, change('o', set), 'never changes');
      }
      await refuses(db, change('p', `"ownerHash" = '${hashOf('boris')}'`), 'never changes');
      await refuses(db, change('p', `kind = 'other', "ownerHash" = NULL`), 'never changes');
      await refuses(
        db,
        change('o', `kind = 'personal', "ownerHash" = '${hashOf('anna')}'`),
        'never changes'
      );
    });

    it('never loses a row', async () => {
      await passes(db, callRow('a', 1));
      await passes(db, callRow('b', 2));
      for (const sql of [
        `DELETE FROM image_ai_calls WHERE "callId" = 'a'`,
        `DELETE FROM image_ai_calls WHERE "callId" = 'b'`,
        'TRUNCATE image_ai_calls',
      ]) {
        await refuses(db, sql, 'never deleted from the record');
      }
    });

    it('has numbers from 1 without a gap', async () => {
      await refuses(db, callRow('x', 0), 'no gap');
      await refuses(db, callRow('x', 2), 'no gap');
      await passes(db, `${callRow('a', 1)}; ${callRow('b', 2)}`);
      await refuses(db, callRow('x', 2), 'no gap');
      await refuses(db, callRow('x', 4), 'no gap');
      await refuses(db, `${callRow('x', 3)}; ${callRow('y', 5)}`, 'no gap');
      await passes(db, callRow('c', 3));
    });

    it('has no gap after two transactions at once, whichever of them ends', async () => {
      const [one, two] = [await connect(database), await connect(database)];
      const numbers = async () =>
        (await db.query('SELECT number FROM image_ai_calls ORDER BY 1')).rows.map((r) => r.number);

      await one.query('BEGIN');
      await one.query(callRow('a', 1));
      // The number after one that may still disappear.
      expect(await outcome(two.query(callRow('b', 2)))).toContain('no gap');
      const waiting = outcome(two.query(callRow('b', 1)));
      await waitForLocks(database, 1);
      await one.query('ROLLBACK');
      expect(await waiting).toBe('passed');
      expect(await numbers()).toEqual([1]);

      await one.query('BEGIN');
      await one.query(callRow('c', 2));
      const second = outcome(two.query(callRow('d', 2)));
      await waitForLocks(database, 1);
      await one.query('COMMIT');
      expect(await second).toContain('image_ai_calls_number_key');
      expect(await outcome(two.query(callRow('d', 3)))).toBe('passed');
      expect(await numbers()).toEqual([1, 2, 3]);
    });

    it('accepts only the listed values', async () => {
      await refuses(db, callRow('x', 1, { state: 'other' }), 'begins as open');
      await refuses(db, callRow('x', 1, { kind: 'text' }), 'image_ai_calls_kind_check');
      await refuses(
        db,
        callRow('x', 1, { monthStart: '2026-12-02' }),
        'image_ai_calls_month_check'
      );
      await refuses(db, callRow('x', 1, { reservedMicroUsd: -1 }), 'image_ai_calls_not_negative');
      await passes(db, callRow('x', 1));
      await refuses(db, record('x', 'done', 5), 'image_ai_calls_state_check');
    });

    describe('and the month', () => {
      const LESS = 'the month has less spent than its picture calls';
      const month = (set: string) =>
        `UPDATE ai_monthly_budgets SET ${set} WHERE "monthStart" = '${MONTH}'`;

      it('has at least the recorded amounts as spent', async () => {
        await passes(db, month('"spentMicroUsd" = 0'));
        await passes(db, `${callRow('a', 1)}; ${callRow('b', 2)}; ${callRow('c', 3)}`);
        await refuses(db, record('a', 'settled', 300), LESS);
        // The record is written first, as the order of the locks wants it.
        await passes(db, `${record('a', 'settled', 300)}; ${month('"spentMicroUsd" = 300')}`);
        await refuses(db, record('b', 'unknown', 1000), LESS);
        await refuses(db, record('a', 'settled', 301), LESS);
        await refuses(
          db,
          `${record('b', 'unknown', 1000)}; ${month('"spentMicroUsd" = 1299')}`,
          LESS
        );
        await passes(db, `${record('b', 'unknown', 1000)}; ${month('"spentMicroUsd" = 1300')}`);
        await passes(db, record('c', 'cancelled', 0));
      });

      it('is not lowered, moved or deleted below its calls', async () => {
        await passes(db, `${callRow('a', 1)}; ${record('a', 'settled', 300)}`);
        await refuses(db, month('"spentMicroUsd" = 299'), LESS);
        await refuses(db, month(`"monthStart" = '${NEXT_MONTH}'`), LESS);
        await refuses(db, `DELETE FROM ai_monthly_budgets WHERE "monthStart" = '${MONTH}'`, LESS);
        await refuses(db, 'TRUNCATE ai_monthly_budgets', 'never truncated');
        await passes(db, month('"spentMicroUsd" = 300'));
        // A month without picture calls stays as free as before.
        await passes(db, `DELETE FROM ai_monthly_budgets WHERE "monthStart" <> '${MONTH}'`);
      });

      it('may be emptied while no picture call has a cost', async () => {
        await passes(db, callRow('a', 1));
        await passes(db, 'TRUNCATE ai_monthly_budgets');
      });

      it('covers two records that end at once', async () => {
        await passes(db, month('"spentMicroUsd" = 1500'));
        await passes(db, `${callRow('a', 1)}; ${callRow('b', 2)}`);
        const [one, two] = [await connect(database), await connect(database)];
        // Each alone fits into what other AI calls have spent; both do not.
        await one.query(`BEGIN; ${record('a', 'settled', 1000)}; SET CONSTRAINTS ALL IMMEDIATE`);
        const second = outcome(
          two.query(`BEGIN; ${record('b', 'settled', 1000)}; SET CONSTRAINTS ALL IMMEDIATE`)
        );
        await waitForLocks(database, 1);
        await one.query('COMMIT');
        expect(await second).toContain(LESS);
        await two.query('ROLLBACK');
        await refuses(
          db,
          `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; ${record('b', 'settled', 5)}`,
          'READ COMMITTED'
        );
      });
    });
  });

  describe('the place', () => {
    let db: Client;
    beforeEach(async () => {
      ({ client: db } = await opened());
    });
    const place = (set: string) => `UPDATE image_ai_call_place SET ${set}`;

    it('is one row that is never deleted', async () => {
      await refuses(db, 'INSERT INTO image_ai_call_place (id) VALUES (2)', 'one_row_check');
      await refuses(
        db,
        'INSERT INTO image_ai_call_place (id) VALUES (1)',
        'image_ai_call_place_pkey'
      );
      await refuses(db, place('id = 2'), 'one_row_check');
      await refuses(db, 'DELETE FROM image_ai_call_place', 'never deleted');
      await refuses(db, 'TRUNCATE image_ai_call_place', 'never deleted');
    });

    it('has a call and its term together', async () => {
      await refuses(db, place(`"callId" = 'a'`), 'image_ai_call_place_call_check');
      await refuses(db, place('"expiresAt" = now()'), 'image_ai_call_place_call_check');
      await passes(db, place(`"callId" = 'a', "expiresAt" = now()`));
      await passes(db, place('"callId" = NULL, "expiresAt" = NULL'));
    });

    it('opens and closes, and keeps its fence', async () => {
      await passes(db, place('fenced = true, "acceptFrom" = now()'));
      await passes(db, place('"acceptFrom" = NULL'));
      await refuses(db, place('fenced = false'), 'never taken away');
    });
  });

  describe('personal pictures', () => {
    let db: Client;
    beforeEach(async () => {
      ({ client: db } = await opened());
      await db.query(spend(1_000_000));
    });

    it('have an attempt and a call of one account', async () => {
      const call = (userId: string) =>
        callRow('p', 1, { kind: 'personal', ownerHash: hashOf(userId) });
      await refuses(db, call('anna'), 'a personal picture call needs its attempt');
      await refuses(db, `${call('anna')}; ${attemptRow('p', 'boris')}`, 'of its account');
      await refuses(db, `${call('anna')}; ${attemptRow('q', 'anna')}`, 'needs its attempt');
      await refuses(
        db,
        `${callRow('p', 1)}; ${attemptRow('p', 'anna')}`,
        'needs the personal picture call'
      );
      await refuses(db, attemptRow('p', 'anna'), 'needs the personal picture call');
      // In either order, within one transaction.
      await passes(db, `${attemptRow('p', 'anna')}; ${call('anna')}`);
      await passes(db, personal('q', 2, 'anna'));
    });

    it('are the only calls with an owner or the mark', async () => {
      const owner = 'image_ai_calls_owner_check';
      await refuses(db, callRow('o', 1, { ownerHash: hashOf('anna') }), owner);
      await refuses(db, callRow('o', 1, { kind: 'personal' }), owner);
      await passes(db, callRow('o', 1));
      await refuses(db, change('o', '"accountDeleted" = true'), 'image_ai_calls_deleted_check');
    });

    it('get the mark only when the account is gone, and keep it', async () => {
      await passes(db, personal('p', 1, 'anna'));
      await refuses(
        db,
        change('p', '"accountDeleted" = true'),
        'the account of this picture call exists'
      );
      await passes(db, `DELETE FROM users WHERE id = 'anna'`);
      expect(await callOf(db, 'p')).toMatchObject({ state: 'open', accountDeleted: true });
      await refuses(db, change('p', '"accountDeleted" = false'), 'never taken away');
      // The late answer is recorded as for any other call.
      await passes(db, record('p', 'settled', 400));
    });

    it('lose no attempt of a living account', async () => {
      await passes(db, personal('p', 1, 'anna'));
      await passes(db, personal('q', 2, 'anna'));
      const alive = 'an attempt is deleted only with its account';
      await refuses(db, `DELETE FROM personal_emoji_attempts WHERE id = 'p'`, alive);
      await refuses(
        db,
        `DELETE FROM personal_emoji_attempts WHERE id = 'p'; ${change('p', '"accountDeleted" = true')}`,
        'the account of this picture call exists'
      );
      await refuses(
        db,
        `DELETE FROM personal_emoji_attempts WHERE id = 'p'; ${attemptRow('p', 'anna')}`,
        alive
      );
      // Deleted and made again with the same id: the account exists at the end.
      await refuses(
        db,
        `DELETE FROM users WHERE id = 'anna';
         INSERT INTO users (id, email, "updatedAt") VALUES ('anna', 'anna@example.test', now())`,
        alive
      );
      await refuses(db, 'TRUNCATE personal_emoji_attempts', 'never truncated');
      await refuses(db, 'TRUNCATE users CASCADE', 'never truncated');
      const never = 'the call and the account of an attempt never change';
      await refuses(
        db,
        `UPDATE personal_emoji_attempts SET "userId" = 'boris' WHERE id = 'p'`,
        never
      );
      await refuses(db, `UPDATE personal_emoji_attempts SET id = 'r' WHERE id = 'p'`, never);
      await refuses(db, `UPDATE users SET id = 'other' WHERE id = 'anna'`, never);
      await passes(
        db,
        `UPDATE personal_emoji_attempts SET outcome = 'stored', "finishedAt" = now(), token = 't' WHERE id = 'p'`
      );
    });

    it('leave the tables free for TRUNCATE while there are no attempts', async () => {
      await passes(db, 'TRUNCATE users CASCADE');
    });

    it('accept only the listed values and at most 300 KB', async () => {
      const emoji = (size: number, token = 't') =>
        `INSERT INTO personal_emojis (token, "userId", "productId", bytes)
         VALUES ('${token}', 'anna', 'quince', decode(repeat('00', ${size}), 'hex'))`;
      const draft = (size: number, source = 'text', userId = 'anna') =>
        `INSERT INTO personal_emoji_drafts ("userId", token, name, source, bytes, "expiresAt")
         VALUES ('${userId}', 't', 'Айва', '${source}', decode(repeat('00', ${size}), 'hex'), now())`;
      for (const size of [0, 307_201]) {
        await refuses(db, emoji(size), 'personal_emojis_bytes_check');
        await refuses(db, draft(size), 'personal_emoji_drafts_bytes_check');
      }
      await refuses(db, draft(1, 'video'), 'personal_emoji_drafts_source_check');
      await passes(db, emoji(307_200));
      await passes(db, draft(307_200));
      await refuses(db, emoji(1, 'u'), 'personal_emojis_productId_key');
      await refuses(db, draft(1), 'personal_emoji_drafts_pkey');
      await refuses(db, draft(1, 'photo', 'boris'), 'personal_emoji_drafts_token_key');
      await passes(db, personal('p', 1, 'anna'));
      const attempt = (set: string) => `UPDATE personal_emoji_attempts SET ${set}`;
      await refuses(db, attempt(`outcome = 'other'`), 'attempts_outcome_check');
      await refuses(db, attempt(`"requestDigest" = 'typed text'`), 'attempts_digest_check');
      await refuses(db, attempt(`"monthStart" = '2026-12-02'`), 'attempts_month_check');
      for (const value of ['stored', 'failed', 'not_billed', 'running']) {
        await passes(db, attempt(`outcome = '${value}'`));
      }

      await passes(db, `DELETE FROM products WHERE id = 'quince'`);
      expect((await stateOf(db)).personal_emojis).toEqual([]);
    });
  });

  // The code of `master`, unchanged, on a migrated database.
  describe('the present code', () => {
    let db: Client;
    let app: { prisma: { $disconnect: () => Promise<void> } };
    const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const budget = async () => {
      const { rows } = await db.query(
        `SELECT "reservedMicroUsd"::int AS reserved, "spentMicroUsd"::int AS spent
         FROM ai_monthly_budgets WHERE "monthStart" = $1::timestamptz AT TIME ZONE 'UTC'`,
        [month.toISOString()]
      );
      return rows[0] ?? { reserved: 0, spent: 0 };
    };

    beforeAll(async () => {
      const { database, client } = await opened();
      // As some time after the command `open`.
      await client.query(
        `UPDATE image_ai_call_place SET fenced = true, "acceptFrom" = now() AT TIME ZONE 'UTC' - interval '1 minute'`
      );
      vi.stubEnv('DATABASE_URL', urlOf(database));
      for (const name of [
        'AI_MONTHLY_BUDGET_USD',
        'AI_DAILY_CALLS_PER_USER',
        'GOOGLE_IMAGE_MODEL',
        'IMAGEN_MODEL',
        'GOOGLE_TEXT_MODEL',
        'UPSTASH_REDIS_REST_URL',
        'UPSTASH_REDIS_REST_TOKEN',
        'RESEND_API_KEY',
      ]) {
        vi.stubEnv(name, '');
      }
      app = (await import('@/lib/prisma')) as unknown as typeof app;
      appDatabase = database;
      await closeClients();
    });
    let appDatabase: string;
    beforeEach(async () => {
      db = await connect(appDatabase);
    });
    afterAll(async () => {
      await cleanUp({
        prisma: () => app?.prisma.$disconnect(),
        environment: () => vi.unstubAllEnvs(),
      });
    });

    const person = { id: 'boris', role: 'USER' };
    const usage = { promptTokenCount: 100, candidatesTokenCount: 200, totalTokenCount: 300 };
    /** The three doors to a paid call, each with a provider that is only a counter. */
    async function doors(provider: () => Promise<void> = async () => {}) {
      const { recordImageProviderAttempt, recordTextProviderAttempt, DEFAULT_GOOGLE_IMAGE_MODEL } =
        await import('@/lib/ai-pricing');
      const { runImageAiCall } = await import('@/lib/image-ai-call');
      const { runTextAiCall, runMonthlyBudgetedTextAiCall } = await import('@/lib/text-ai-call');
      const sent = vi.fn(provider);
      const text = async () => {
        await sent();
        recordTextProviderAttempt({
          model: 'gemini-helium',
          promptChars: 5,
          outcome: 'ok',
          usageMetadata: usage,
        });
        return 'answer';
      };
      const image = async () => {
        await sent();
        recordImageProviderAttempt({
          provider: 'gemini',
          model: DEFAULT_GOOGLE_IMAGE_MODEL,
          promptChars: 5,
          outcome: 'ok',
          googleUsageMetadata: usage,
        });
        return 'answer';
      };
      return {
        sent,
        picture: () =>
          runImageAiCall(person, 'ru', image, { provider: 'gemini', prompt: 'quince' }),
        text: () => runTextAiCall(person, 'ru', text, { prompt: 'quince' }),
        cli: () => runMonthlyBudgetedTextAiCall({ prompt: 'quince' }, text),
      };
    }

    it('reserves and settles pictures and texts', async () => {
      const before = await budget();
      const during: { reserved: number; spent: number }[] = [];
      const { sent, picture, text, cli } = await doors(async () => {
        during.push(await budget());
      });
      for (const call of [picture, text, cli]) {
        const [start, seen] = [await budget(), during.length];
        expect(await call()).toBe('answer');
        expect(during[seen].reserved).toBeGreaterThan(start.reserved);
        const end = await budget();
        expect(end.reserved).toBe(start.reserved);
        expect(end.spent).toBeGreaterThan(start.spent);
      }
      expect(sent).toHaveBeenCalledTimes(3);
      expect((await budget()).spent).toBeGreaterThan(before.spent);
    });

    it.each([
      [
        'in a restored copy',
        `"openedFor" = 'another/database/'`,
        `"openedFor" = ai_database_identity()`,
      ],
      ['after `close`', `"acceptFrom" = NULL`, `"acceptFrom" = now() AT TIME ZONE 'UTC'`],
    ])('sends no picture %s and still records a running call', async (name, set, back) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const calling = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const running = await doors(async () => {
        calling.resolve();
        await release.promise;
      });
      const start = await budget();
      const answer = running.picture();
      await Promise.race([calling.promise, answer]);
      await db.query(`UPDATE image_ai_call_place SET ${set}`);

      const { sent, picture, text, cli } = await doors();
      expect(((await picture()) as Response).status).toBe(503);
      expect(sent).not.toHaveBeenCalled();
      if (name === 'in a restored copy') {
        expect(((await text()) as Response).status).toBe(503);
        await expect(cli()).rejects.toMatchObject({ code: 'MONTHLY_BUDGET_UNAVAILABLE' });
        expect(sent).not.toHaveBeenCalled();
      } else {
        expect([await text(), await cli()]).toEqual(['answer', 'answer']);
      }

      release.resolve();
      expect(await answer).toBe('answer');
      const end = await budget();
      expect(end.reserved).toBe(start.reserved);
      expect(end.spent).toBeGreaterThan(start.spent);
      await db.query(`UPDATE image_ai_call_place SET ${back}`);
      log.mockRestore();
    });

    describe('deletes a user with attempts', () => {
      const ways: Record<string, (id: string) => Promise<unknown>> = {
        'the own account': async (userId) =>
          (await import('@/lib/account')).deleteAccount({
            userId,
            password: PASSWORD,
          } as never),
        'an administrator': async (userId) =>
          (await import('@/lib/family/membership')).deleteUserAsAdministrator({
            userId,
            actorId: 'admin',
            consent: undefined,
          }),
        'the guest cleanup': async () =>
          (await import('@/lib/guest-cleanup')).cleanupInactiveGuests(),
        'the undo of a registration': async (userId) =>
          (await import('@/lib/registration-undo')).undoRegistration(userId),
        'plain SQL': (userId) => db.query('DELETE FROM users WHERE id = $1', [userId]),
      };
      it.each(Object.keys(ways))('by %s, and the record says so', async (way) => {
        const { rows } = await db.query('SELECT count(*)::int AS n FROM image_ai_calls');
        const [n, id] = [rows[0].n, `user-${rows[0].n}`];
        const guest = way === 'the guest cleanup';
        await db.query(
          `INSERT INTO users (id, email, password, role, "emailVerified", "isGuest", "guestLastActiveAt", "updatedAt")
           VALUES ('admin', 'admin@example.test', NULL, 'ADMIN', now(), false, NULL, now()),
             ($1, $1 || '@example.test', $2, 'USER', NULL, $3, $4, now())
           ON CONFLICT DO NOTHING`,
          [id, await bcrypt.hash(PASSWORD, 4), guest, guest ? '2020-01-01' : null]
        );
        await passes(db, personal(`${id}-1`, n + 1, id));
        await passes(db, `${personal(`${id}-2`, n + 2, id)}; ${record(`${id}-2`, 'cancelled', 0)}`);
        await passes(db, personal(`boris-${n}`, n + 3, 'boris'));
        const before = await stateOf(db);
        await ways[way](id);
        const after = await stateOf(db);
        expect(after.users.map((row) => row.id)).not.toContain(id);
        expect(after.personal_emoji_attempts).toEqual(
          before.personal_emoji_attempts.filter((row) => row.userId !== id)
        );
        const byNumber = (list: Row[]) =>
          Object.fromEntries(list.map((row) => [String(row.number), row]));
        const marked = before.image_ai_calls.map((row) =>
          row.ownerHash === hashOf(id) ? { ...row, accountDeleted: true } : row
        );
        expect(byNumber(after.image_ai_calls)).toEqual(byNumber(marked));
        expect(after.ai_monthly_budgets).toEqual(before.ai_monthly_budgets);
      });
    });
  });

  // docs/ops.md: pg_dump --format=custom, then pg_restore --no-owner --no-privileges --exit-on-error.
  describe('a restored copy', () => {
    const local = () => {
      const { hostname, port, username, password } = new URL(url!);
      return {
        PGHOST: hostname,
        PGPORT: port || '5432',
        PGUSER: decodeURIComponent(username),
        PGPASSWORD: decodeURIComponent(password),
      };
    };
    const restore = (env: Record<string, string>, database: string, dump: string) =>
      succeeds(
        'pg_restore',
        ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', database, dump],
        env
      );
    /** The very first statements in a copy: all rises are refused, lowering passes. */
    async function isClosed(client: Client) {
      await refuses(client, reserve(), NOT_OPENED);
      await refuses(client, reserve(NEXT_MONTH), NOT_OPENED);
      await refuses(
        client,
        `SELECT set_config('clickmoji.ai_writer', '1', true); ${reserve()}`,
        NOT_OPENED
      );
      expect((await client.query(settle(MONTH, 1000))).rowCount).toBe(1);
    }

    it('refuses paid AI in another cluster and in another database, and the source goes on', async () => {
      const { client: source, database } = await opened();
      await source.query(spend(5000));
      await passes(source, personal('p1', 1, 'anna'));
      await passes(source, personal('p2', 2, 'boris'));
      await passes(source, `${callRow('o3', 3)}; ${record('o3', 'unknown', 1000)}`);
      await source.query(`INSERT INTO personal_emojis (token, "userId", "productId", bytes)
        VALUES ('t', 'anna', 'quince', '\\x00ff')`);
      const state = await stateOf(source);
      const dump = inWork('copy.dump');
      await succeeds('pg_dump', ['--format=custom', '--file', dump, database], local());

      const beside = await createDatabase();
      await restore(local(), beside, dump);

      const data = inWork('cluster');
      const socket = inWork('socket');
      mkdirSync(socket, { mode: 0o700 });
      await succeeds('initdb', [
        '-D',
        data,
        '-U',
        'postgres',
        '--no-locale',
        '--encoding=UTF8',
        '-A',
        'trust',
      ]);
      await control('start');
      try {
        const elsewhere = { PGHOST: socket, PGPORT: '5432', PGUSER: 'postgres' };
        // As the owner of the target, who is no superuser.
        await succeeds('createuser', ['restorer'], elsewhere);
        await succeeds('createdb', ['--owner=restorer', 'copy'], elsewhere);
        await restore({ ...elsewhere, PGUSER: 'restorer' }, 'copy', dump);
        const far = () => open(`postgresql://restorer@localhost/copy?host=${socket}`);
        for (const copy of [await connect(beside), await far()]) {
          expect(await stateOf(copy)).toEqual(state);
          await isClosed(copy);
          // The guards of the record came with the copy.
          await refuses(copy, 'DELETE FROM image_ai_calls', 'never deleted from the record');
          await passes(copy, `DELETE FROM users WHERE id = 'anna'`);
          expect(await callOf(copy, 'p1')).toMatchObject({ accountDeleted: true });
        }

        // Opened by hand, a database stays open after a restart: its identity is the same.
        await (
          await far()
        ).query('UPDATE image_ai_call_place SET "openedFor" = ai_database_identity()');
        await control('restart');
        expect((await (await far()).query(reserve())).rowCount).toBe(1);
      } finally {
        await control('stop');
      }

      expect((await source.query(reserve())).rowCount).toBe(1);
      expect((await source.query(reserve(NEXT_MONTH))).rowCount).toBe(1);
    });

    it('refuses paid AI on another branch of Neon, which has the same cluster and database', async () => {
      const database = await createDatabase(old);
      const timeline = (id: string) =>
        server.query(`ALTER DATABASE ${database} SET neon.timeline_id = '${id}'`);
      await timeline('a1');
      await deploy(database, 'after');
      const production = await connect(database);
      const { rows } = await production.query('SELECT "openedFor" FROM image_ai_call_place');
      expect(rows[0].openedFor).toMatch(/^\d+\/\d+\/a1$/);
      expect((await production.query(reserve())).rowCount).toBe(1);

      await timeline('b2');
      await isClosed(await connect(database));
      await timeline('a1');
      expect((await (await connect(database)).query(reserve())).rowCount).toBe(1);
    });

    // The workflow that migrates production reads the identity when the function is not there yet.
    it('is read before the migration as the function gives it afterwards', async () => {
      const database = await createDatabase(old);
      const timeline = (id: string) =>
        server.query(`ALTER DATABASE ${database} SET neon.timeline_id = '${id}'`);
      const address = `${urlOf(database)}?sslmode=disable`;
      const read = () => readIdentity(address);
      const script = () =>
        run(process.execPath, ['scripts/check-production-identity.mjs'], { DATABASE_URL: address });

      const unnamed = { ok: false, line: `${NOT_PROVEN} (empty: timeline_id)` };
      expect(await check(read, '')).toEqual(unnamed);
      expect(await script()).toEqual({ status: 1, output: `${unnamed.line}\n` });

      await timeline('a1');
      const before = (await read()) as Row[];
      expect(await script()).toEqual({ status: 1, output: `${NOT_PROVEN}\n` });
      await deploy(database, 'after');
      const client = await connect(database);
      const { rows } = await client.query('SELECT ai_database_identity() AS identity');
      const { system_identifier, database_oid, timeline_id } = before[0];
      expect(`${system_identifier}/${database_oid}/${timeline_id}`).toBe(rows[0].identity);
      const expected = hashOf(rows[0].identity);
      expect(await check(read, expected)).toEqual({ ok: true, line: CONFIRMED });

      // Another branch, and another database of the same cluster.
      await timeline('b2');
      expect(await check(read, expected)).toEqual({ ok: false, line: NOT_PROVEN });
      await timeline('a1');
      const beside = await createDatabase(old);
      await server.query(`ALTER DATABASE ${beside} SET neon.timeline_id = 'a1'`);
      const other = () => readIdentity(`${urlOf(beside)}?sslmode=disable`);
      expect(await check(other, expected)).toEqual({ ok: false, line: NOT_PROVEN });

      // No right to read the cluster.
      await client.query('REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC');
      const stranger = await strangerRole.create();
      const denied = () => readIdentity(`${urlOf(database, stranger)}?sslmode=disable`);
      await expect(denied()).rejects.toThrow('permission denied for function pg_control_system');
      expect(await check(denied, expected)).toEqual({ ok: false, line: NOT_PROVEN });
    });
  });
});
