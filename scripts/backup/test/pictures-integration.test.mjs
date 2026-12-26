// AC-6 of AGE-2098: every rule of the check of the picture budget, with the real migrations, the real
// pg_dump and PostgreSQL 17, the list of tables in use and the whole pipeline. Runs only with
// CLICKMOJI_BACKUP_INTEGRATION=1. Every case has a database and a backup directory of its own.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EXIT, LOCK_NAME, MESSAGES } from '../constants.mjs';
import { RETENTION_TABLES } from '../retention-tables.mjs';
import { listCopies, makeSandbox, readStatus } from './helpers.mjs';
import { execute, SKIP, startPostgres } from './real-postgres.mjs';

const DECEMBER = '2026-12-01';
const hash = (user) => crypto.createHash('sha256').update(user).digest('hex');

// What the site does, each step in one transaction.
const begins = (number, user = null, id = `call-${number}`) => `
  BEGIN;
  INSERT INTO image_ai_calls ("callId", number, "monthStart", kind, "reservedMicroUsd", state, "ownerHash")
  VALUES ('${id}', ${number}, '${DECEMBER}', '${user ? 'personal' : 'other'}', 100000, 'open',
    ${user ? `'${hash(user)}'` : 'NULL'});
  ${
    user
      ? `INSERT INTO personal_emoji_attempts (id, "userId", "requestDigest", "monthStart", outcome)
         VALUES ('${id}', '${user}', '${'0'.repeat(64)}', '${DECEMBER}', 'running');`
      : ''
  }
  COMMIT;`;
const becomes = (number, state, recorded) => `
  BEGIN;
  UPDATE ai_monthly_budgets SET "spentMicroUsd" = "spentMicroUsd" + ${recorded}
    - (SELECT COALESCE("recordedMicroUsd", 0) FROM image_ai_calls WHERE number = ${number})
  WHERE "monthStart" = '${DECEMBER}';
  UPDATE image_ai_calls SET state = '${state}', "recordedMicroUsd" = ${recorded}, "finishedAt" = now()
  WHERE number = ${number};
  COMMIT;`;
const picture = (user, product, token = `tok-${product}`) => `
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "imageUrl", "updatedAt")
  VALUES ('${product}', 'x', 'x', '', 'fruit', false, '${user}', '/api/personal-emoji/${token}', now());
  INSERT INTO personal_emojis (token, "userId", "productId", bytes)
  VALUES ('${token}', '${user}', '${product}', '\\x01');`;
const accountGone = (user) => `
  BEGIN;
  DELETE FROM products WHERE "createdById" = '${user}';
  DELETE FROM users WHERE id = '${user}';
  COMMIT;`;

// Before the first protected copy: people, products, a month of paid texts.
const EMPTY = `
  INSERT INTO users (id, email, name, "updatedAt")
  SELECT id, id || '@example.invalid', 'x', now()
  FROM unnest(ARRAY['acct-a', 'acct-b', 'acct-c', 'acct-d', 'acct-e']) id
  UNION ALL SELECT 'more-' || g, g || '@example.invalid', 'x', now() FROM generate_series(1, 15) g;
  INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
  VALUES ('fruit', 'x', 'Fruit', '', 1, now());
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "updatedAt")
  SELECT 'shared-' || g, 'x', 'x', '', 'fruit', true, now() FROM generate_series(1, 40) g;
  INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "updatedAt")
  VALUES ('plain-a', 'x', 'x', '', 'fruit', false, 'acct-a', now());
  INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd", "spentMicroUsd")
  VALUES ('2026-11-01', 0, 900000), ('${DECEMBER}', 0, 0);`;
// acct-b owns most of the pictures and attempts; acct-d is gone after a call; the last call runs.
const FILLED = `
  ${['pic-1', 'pic-2', 'pic-3', 'pic-4', 'pic-5'].map((product) => picture('acct-b', product)).join('')}
  ${picture('acct-a', 'pic-a')} ${picture('acct-e', 'pic-e')}
  INSERT INTO personal_emoji_drafts ("userId", token, name, source, bytes, "expiresAt")
  SELECT 'more-' || g, 'draft-' || g, 'x', 'text', '\\x01', now() FROM generate_series(1, 5) g;
  ${begins(1, 'acct-a')} ${becomes(1, 'settled', 50000)}
  ${begins(2)} ${becomes(2, 'settled', 60000)}
  ${begins(3, 'acct-b')} ${becomes(3, 'unknown', 100000)}
  ${begins(4, 'acct-c')} ${becomes(4, 'cancelled', 0)}
  ${begins(5)} ${becomes(5, 'unknown', 100000)}
  ${begins(6, 'acct-b')}
  ${begins(7, 'acct-d')} ${becomes(7, 'settled', 70000)} ${accountGone('acct-d')}
  ${begins(8, 'acct-b')} ${becomes(8, 'settled', 80000)}
  ${begins(9, 'acct-c')}`;

const call = (number) => `WHERE number = ${number}`;
const attempt = (number) => `WHERE id = 'call-${number}'`;
const lost = (number) =>
  `DELETE FROM image_ai_calls ${call(number)}; DELETE FROM personal_emoji_attempts ${attempt(number)};`;
const set = (number, values) => `UPDATE image_ai_calls SET ${values} ${call(number)};`;
const state = (number, name, recorded) =>
  set(number, `state = '${name}', "recordedMicroUsd" = ${recorded}`);
// A writer past the triggers and the foreign keys.
const UNGUARDED = 'SET session_replication_role = replica;\n';
const pastCheck = (name, sql) => ({
  sql,
  past: `ALTER TABLE image_ai_calls DROP CONSTRAINT ${name};`,
});

const pictures = (count) => `${MESSAGES.pictureReferences} (${count})`;
const rows = (count) => `${MESSAGES.pictureRows} (строк: ${count})`;

// [what, the change, the message, true when the database lets it happen by itself]
const MOVED = `WHERE token = 'tok-pic-a'`;
const LOSSES = [
  [
    'the row of the place is gone',
    'DELETE FROM image_ai_call_place;',
    `${MESSAGES.picturePlace} (строк: 0)`,
  ],
  ['a saved picture is gone', `DELETE FROM personal_emojis ${MOVED};`, pictures(1), true],
  ['all saved pictures are gone', 'DELETE FROM personal_emojis;', pictures(7), true],
  [
    'a picture went to another product',
    `UPDATE personal_emojis SET "productId" = 'plain-a' ${MOVED};`,
    pictures(1),
    true,
  ],
  [
    'a picture went to another person',
    `UPDATE personal_emojis SET "userId" = 'acct-c' ${MOVED};`,
    pictures(1),
    true,
  ],
  [
    'a picture has another token',
    `UPDATE personal_emojis SET token = 'tok-new' ${MOVED};`,
    pictures(1),
    true,
  ],
  [
    'its product went to another person',
    `UPDATE products SET "createdById" = 'acct-c' WHERE id = 'pic-a';`,
    pictures(1),
    true,
  ],
  [
    'the address is cut',
    `UPDATE products SET "imageUrl" = left("imageUrl", -1) WHERE id = 'pic-a';`,
    pictures(1),
    true,
  ],
  [
    'a host stands before the address',
    `UPDATE products SET "imageUrl" = 'https://h.invalid' || "imageUrl" WHERE id = 'pic-a';`,
    pictures(1),
    true,
  ],

  ['a finished call is gone in the middle', lost(3), rows(1)],
  ['a running call is gone in the middle', lost(6), rows(1)],
  ['a call is gone and its attempt is not', `DELETE FROM image_ai_calls ${call(1)};`, rows(2)],
  ['a call of no person is gone', `DELETE FROM image_ai_calls ${call(2)};`, rows(1)],
  [
    'a finished call is gone at the end',
    { before: becomes(9, 'settled', 90000), sql: lost(9) },
    rows(1),
  ],
  ['a running call is gone at the end', lost(9), rows(1)],
  [
    'a running call is gone at the end with new ones after it',
    { before: begins(10) + begins(11, 'acct-a'), sql: lost(9) },
    rows(1),
  ],
  [
    'a finished call is gone at the end with new ones after it',
    { before: becomes(9, 'settled', 90000) + begins(10) + begins(11), sql: lost(9) },
    rows(1),
  ],
  [
    'the number of a call that is gone was given again',
    { sql: lost(9), after: begins(9, 'acct-c', 'call-new') },
    rows(1),
  ],
  [
    'all calls and attempts are gone',
    'DELETE FROM image_ai_calls; DELETE FROM personal_emoji_attempts;',
    rows(9),
  ],

  ['an amount is lower', set(1, '"recordedMicroUsd" = 40000'), rows(1)],
  [
    'an amount is lower and the month with it',
    `UPDATE ai_monthly_budgets SET "spentMicroUsd" = "spentMicroUsd" - 10000 WHERE "monthStart" = '${DECEMBER}';
     ${set(1, '"recordedMicroUsd" = 40000')}`,
    rows(1),
  ],
  ['unknown became a lower cost', state(3, 'settled', 90000), rows(1)],
  ['settled became open', state(1, 'open', 'NULL'), rows(1)],
  ['settled became cancelled', state(1, 'cancelled', 0), rows(1)],
  ['unknown became open', state(3, 'open', 'NULL'), rows(1)],
  ['unknown became cancelled', state(3, 'cancelled', 0), rows(1)],
  ['cancelled became open', state(4, 'open', 'NULL'), rows(1)],
  ['cancelled became settled', state(4, 'settled', 0), rows(1)],

  [
    'the attempt of a living account is gone',
    `DELETE FROM personal_emoji_attempts ${attempt(1)};`,
    rows(1),
  ],
  [
    'the same with a false mark',
    `DELETE FROM personal_emoji_attempts ${attempt(1)}; ${set(1, '"accountDeleted" = true')}`,
    rows(1),
  ],
  ['a false mark beside the attempt', set(1, '"accountDeleted" = true'), rows(1)],
  ['the mark of a deleted account was taken away', set(7, '"accountDeleted" = false'), rows(1)],
  [
    'an account is there again under the id of a deleted one',
    `INSERT INTO users (id, email, name, "updatedAt") VALUES ('acct-d', 'd@example.invalid', 'x', now());`,
    rows(1),
    true,
  ],
  [
    'an account is gone without the mark',
    `DELETE FROM personal_emoji_attempts WHERE "userId" = 'acct-c'; DELETE FROM users WHERE id = 'acct-c';`,
    rows(2),
    true, // with its triggers the database sets the mark
  ],
  [
    'a call and its attempt went to another living account',
    `${set(1, `"ownerHash" = '${hash('acct-c')}'`)} UPDATE personal_emoji_attempts SET "userId" = 'acct-c' ${attempt(1)};`,
    rows(1),
  ],
  [
    'only the attempt went to another account',
    `UPDATE personal_emoji_attempts SET "userId" = 'acct-c' ${attempt(1)};`,
    rows(1),
  ],
  [
    'an attempt has no call',
    `INSERT INTO personal_emoji_attempts (id, "userId", "requestDigest", "monthStart", outcome) VALUES ('call-0', 'acct-a', '${'0'.repeat(64)}', '${DECEMBER}', 'failed');`,
    rows(1),
  ],
  [
    'a call of no person has an owner',
    pastCheck('image_ai_calls_owner_check', set(2, `"ownerHash" = '${hash('acct-a')}'`)),
    rows(1),
  ],
  [
    'a call of no person has the mark',
    pastCheck('image_ai_calls_deleted_check', set(2, '"accountDeleted" = true')),
    rows(1),
  ],

  [
    'a call has another id',
    `${set(1, `"callId" = 'call-x'`)} UPDATE personal_emoji_attempts SET id = 'call-x' ${attempt(1)};`,
    rows(1),
  ],
  ['a call has another month', set(2, `"monthStart" = '2026-11-01'`), rows(1)],
  ['a call has another reservation', set(2, '"reservedMicroUsd" = 100001'), rows(1)],
  [
    'two calls changed their numbers',
    `${set(2, 'number = 99')} ${set(5, 'number = 2')} ${set(99, 'number = 5')}`,
    rows(2),
  ],
  [
    'the month has less than its calls',
    `UPDATE ai_monthly_budgets SET "spentMicroUsd" = "spentMicroUsd" - 1 WHERE "monthStart" = '${DECEMBER}';`,
    rows(1),
  ],
  [
    'the month is gone',
    `DELETE FROM ai_monthly_budgets WHERE "monthStart" = '${DECEMBER}';`,
    rows(1),
  ],
];

// Steps that the site and people may make. Each one is followed by a copy.
const LAWFUL = [
  [
    'all drafts expired, two costs were raised, and there are new calls of both kinds',
    `DELETE FROM personal_emoji_drafts; ${becomes(1, 'settled', 75000)} ${becomes(3, 'settled', 130000)}
     ${begins(10, 'acct-a')} ${begins(11)}`,
  ],
  ['an account without a call is deleted', accountGone('acct-e')],
  [
    'an account with most rows is deleted during its call',
    accountGone('acct-b'),
    'and the call ends later',
    becomes(6, 'settled', 99000),
  ],
  ['an account is deleted after its calls', becomes(9, 'cancelled', 0) + accountGone('acct-c')],
  ['running calls end in every way', becomes(6, 'unknown', 100000) + becomes(9, 'settled', 1)],
  [
    'a picture is replaced, and a product is deleted with its own',
    `BEGIN;
     UPDATE personal_emojis SET token = 'tok-new' ${MOVED};
     UPDATE products SET "imageUrl" = '/api/personal-emoji/tok-new' WHERE id = 'pic-a';
     COMMIT;
     DELETE FROM products WHERE id = 'pic-1';`,
  ],
];

describe('the picture budget on real PostgreSQL 17 (AC-6)', { skip: SKIP, concurrency: 5 }, () => {
  let server;
  let base;
  let count = 0;
  const sandboxes = [];
  const sandboxOf = () => {
    const sandbox = makeSandbox({ retentionTables: RETENTION_TABLES });
    sandboxes.push(sandbox);
    return sandbox;
  };
  const run = async (sandbox, database, ...args) => {
    await new Promise((resolve) => setTimeout(resolve, 1100)); // names have seconds
    const result = await execute(process.execPath, [sandbox.cli, ...args], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: sandbox.tmp,
        DATABASE_URL: server.urlOf(database),
        BACKUP_DIR: sandbox.backupDir,
        BACKUP_STATUS_FILE: sandbox.statusFile,
      },
    });
    const metaDir = path.join(sandbox.backupDir, 'meta');
    // A first run that was refused has published nothing: there is no `meta/` yet.
    const names = existsSync(metaDir) ? readdirSync(metaDir) : [];
    const records = names.map((name) => readFileSync(path.join(metaDir, name), 'utf8'));
    const visible = [result.stdout, result.stderr, readStatus(sandbox), ...records].join('\n');
    for (const secret of [
      /call-/,
      /acct-/,
      /tok-/,
      ...['a', 'b', 'c', 'd'].map((id) => new RegExp(hash(`acct-${id}`))),
    ]) {
      assert.doesNotMatch(visible, secret);
    }
    return result;
  };
  const accepted = async (...args) => {
    const result = await run(...args);
    assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);
  };
  const files = (sandbox) =>
    readdirSync(sandbox.backupDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== LOCK_NAME)
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file, crypto.createHash('sha256').update(readFileSync(file)).digest('hex')]);
  // A database and a directory as they were after the two copies.
  async function start() {
    const sandbox = sandboxOf();
    cpSync(base.backupDir, sandbox.backupDir, { recursive: true });
    count += 1;
    const database = `case_${count}`;
    await server.psql(`CREATE DATABASE ${database} TEMPLATE app STRATEGY file_copy`, 'postgres');
    return { sandbox, database };
  }

  before(async () => {
    server = await startPostgres();
    base = sandboxOf();
    await server.psql(EMPTY);
    await accepted(base, 'app');
    await server.psql(FILLED);
    await accepted(base, 'app');
    assert.equal(listCopies(base.backupDir).length, 2);
  });
  after(() => {
    for (const sandbox of sandboxes) sandbox.cleanup();
    server?.remove();
  });

  for (const [what, change, message, allowed] of LOSSES) {
    it(`${what}: refused, also with the option, and the copies stay`, async () => {
      const {
        sql,
        past = '',
        before: first = '',
        after: last = '',
      } = typeof change === 'string' ? { sql: change } : change;
      const { sandbox, database } = await start();
      if (first) await server.psql(first, database);
      if (!allowed) {
        const guarded = await server.attempt(sql, database, '-1', '-v', 'VERBOSITY=sqlstate');
        assert.match(guarded.stderr, /ERROR: {2}23514\n/, 'the database itself refuses it');
      }
      await server.psql(UNGUARDED + past + sql, database);
      if (last) await server.psql(last, database);
      const kept = files(sandbox);
      for (const args of [[], ['--allow-row-drop']]) {
        const result = await run(sandbox, database, ...args);
        assert.deepEqual([result.status, result.stdout], [EXIT.failed, `backup: ${message}\n`]);
        assert.deepEqual(files(sandbox), kept);
      }
      rmSync(sandbox.root, { recursive: true, force: true });
    });
  }

  for (const [what, sql, message] of [
    ['image_ai_call_place', 'DROP TABLE image_ai_call_place;', MESSAGES.pictureTable],
    ['ai_monthly_budgets', 'DROP TABLE ai_monthly_budgets;', MESSAGES.pictureTable],
    ['image_ai_calls', 'DROP TABLE image_ai_calls;', MESSAGES.pictureTable],
    ['personal_emoji_drafts', 'DROP TABLE personal_emoji_drafts;', MESSAGES.retentionTables],
    [
      'the row of the place',
      'DELETE FROM image_ai_call_place;',
      `${MESSAGES.picturePlace} (строк: 0)`,
    ],
  ]) {
    it(`without ${what} neither the first nor a later run publishes`, async () => {
      const { sandbox, database } = await start();
      await server.psql(UNGUARDED + sql, database);
      const first = sandboxOf();
      for (const [own, kept] of [
        [sandbox, files(sandbox)],
        [first, []],
      ]) {
        for (const args of [[], ['--allow-row-drop']]) {
          const result = await run(own, database, ...args);
          assert.deepEqual([result.status, result.stdout], [EXIT.failed, `backup: ${message}\n`]);
          assert.deepEqual(
            files(own).filter(([file]) => !file.endsWith('README.txt') || own === sandbox),
            kept
          );
        }
      }
    });
  }

  for (const [what, change, then, later] of LAWFUL) {
    it(`${what}${then ? `, ${then}` : ''}: published without an option`, async () => {
      const { sandbox, database } = await start();
      for (const sql of [change, later ?? '']) {
        await server.psql(sql, database);
        await accepted(sandbox, database);
      }
      const name = listCopies(sandbox.backupDir).at(-1);
      const record = JSON.parse(
        readFileSync(path.join(sandbox.backupDir, 'meta', `${name}.json`), 'utf8')
      );
      assert.equal('confirmedRowDrops' in record, false);
      assert.equal(record.pictureCalls.entries.length, record.counts['public.image_ai_calls']);
    });
  }
});
