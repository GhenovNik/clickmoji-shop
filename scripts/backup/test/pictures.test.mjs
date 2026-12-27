// The check of the picture budget (AGE-2098, FR-9, FR-20 and INV-4): the report, the part of the record
// and the comparison as pure functions, and the start and the refusals through the pipeline with the
// fake docker. Every case of INV-4 on real PostgreSQL 17 is in pictures-integration.test.mjs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import {
  ENCRYPTED_CONFIRM_STATE_NAME,
  EXIT,
  FAMILY_STATE_NAME,
  LOCK_NAME,
  MESSAGES,
  PICTURE_STATE_NAME,
  VERIFY_PICTURES,
} from '../constants.mjs';
import {
  allowsStart,
  callDigest,
  checkPictureCalls,
  parsePictureReport,
  PICTURE_TABLES,
  picturePart,
  readPicturePart,
} from '../picture-calls.mjs';
import { RETENTION_TABLES } from '../retention-tables.mjs';
import {
  envFor,
  listCopies,
  makeSandbox,
  NO_PICTURES,
  NOW,
  readDockerLog,
  readStatus,
  runCli,
  runConfirmWithFake,
  runWithFake,
  seedBackups,
  syntheticDatabase,
} from './helpers.mjs';

const MONTH = Date.UTC(2026, 11, 1);
const hash = (user) => crypto.createHash('sha256').update(user).digest('hex');
const other = (number, rest = {}) => ({
  number,
  callId: `call-${number}`,
  month: MONTH,
  kind: 'other',
  reserved: 100,
  recorded: 60,
  state: 'settled',
  ownerHash: null,
  accountDeleted: false,
  accountExists: false,
  attempt: 'none',
  ...rest,
});
const personal = (number, user, rest = {}) =>
  other(number, {
    kind: 'personal',
    ownerHash: hash(user),
    accountExists: true,
    attempt: 'owner',
    ...rest,
  });
const OPEN = { state: 'open', recorded: null };
const report = (calls, rest = {}) => ({
  calls,
  months: new Map([[MONTH, 10_000]]),
  attemptsWithoutCall: 0,
  ...rest,
});
const entriesOf = (calls) => checkPictureCalls([], report(calls)).entries;
const line = (...fields) => `${JSON.stringify(fields)}\n`;
const callLine = (call) => line('call', ...Object.values(call));

describe('the report of the picture calls', () => {
  const CALL = callLine(personal(1, 'user-a'));
  const END = line('end', 1, 1, 1, 0, 2, 0);
  const SOUND = CALL + line('month', MONTH, 60) + END;
  const COUNTS = new Map([
    ['public.image_ai_calls', 1],
    ['public.ai_monthly_budgets', 1],
    ['public.personal_emoji_attempts', 1],
    ['public.personal_emojis', 2],
    ['public.personal_emoji_drafts', 4],
    ['public.image_ai_call_place', 1],
  ]);
  const without = (table) => new Map([...COUNTS].filter(([name]) => name !== table));

  it('is read in any order of its lines', () => {
    const expected = {
      calls: [personal(1, 'user-a')],
      months: new Map([[MONTH, 60]]),
      attempts: 1,
      attemptsWithoutCall: 0,
      saved: 2,
      brokenPictures: 0,
      places: 1,
    };
    assert.deepEqual(parsePictureReport(SOUND, COUNTS), expected);
    const reversed = SOUND.trimEnd().split('\n').reverse().join('\n') + '\n';
    assert.deepEqual(parsePictureReport(reversed, COUNTS), expected);
  });

  it('says that a table is missing only when the counts lack one of the six too', () => {
    assert.equal(parsePictureReport('no-table\n', new Map()), null);
    assert.equal(PICTURE_TABLES.length, 6);
    for (const table of PICTURE_TABLES) {
      assert.equal(parsePictureReport('no-table\n', without(table)), null, table);
    }
    assert.throws(() => parsePictureReport('no-table\n', COUNTS), /not read/);
  });

  const changed = (change) => callLine({ ...personal(1, 'user-a'), ...change });
  for (const [what, text, counts = COUNTS] of [
    ['when it is empty', ''],
    ['without its last line break', SOUND.slice(0, -1)],
    ['without its end', SOUND.replace(END, '')],
    ['with two ends', SOUND + END],
    ['with an empty line', `${SOUND}\n`],
    ['with a line that is not JSON', `${SOUND}{\n`],
    ['with an unknown line', SOUND + line('later', 1)],
    ['without a call', SOUND.replace(CALL, '')],
    ['with a month twice', SOUND + line('month', MONTH, 60)],
    ['with a month below zero', SOUND.replace(line('month', MONTH, 60), line('month', MONTH, -1))],
    ['with a call that lacks a field', SOUND.replace(CALL, line('call', 1, 'call-1'))],
    ['with a number as text', SOUND.replace(CALL, changed({ number: '1' }))],
    ['with an amount beyond a safe number', SOUND.replace(CALL, changed({ recorded: 2 ** 53 }))],
    ['with a mark that is null', SOUND.replace(CALL, changed({ accountDeleted: null }))],
    ['with an unknown attempt', SOUND.replace(CALL, changed({ attempt: 'maybe' }))],
    // The drafts and the place are not in the report: any number of drafts is lawful, and the place has a
    // check of its own.
    ...[...COUNTS.keys()]
      .slice(0, 4)
      .map((table) => [`when ${table} has another count`, SOUND, new Map([...COUNTS, [table, 7]])]),
    ...PICTURE_TABLES.flatMap((table) => [
      [`when ${table} has no count`, SOUND, without(table)],
      ...[-1, 0.5, 2 ** 53, '1', null].map((count) => [
        `when ${table} has the count ${JSON.stringify(count)}`,
        SOUND,
        new Map([...COUNTS, [table, count]]),
      ]),
    ]),
  ]) {
    it(`is refused ${what}, and is never "no calls"`, () => {
      assert.throws(() => parsePictureReport(text, counts), { message: /^pictures: / });
    });
  }
});

describe('the part of the record', () => {
  const CALLS = [
    personal(1, 'user-a'),
    other(2, OPEN),
    personal(3, 'user-b', {
      state: 'cancelled',
      recorded: 0,
      accountDeleted: true,
      accountExists: false,
      attempt: 'none',
    }),
  ];
  const counts = { ...NO_PICTURES, 'public.image_ai_calls': 3 };

  it('keeps number, amount, state, the mark and one digest per row, and nothing that names a person', () => {
    const { entries } = picturePart(entriesOf(CALLS));
    assert.deepEqual(entries[1], {
      number: 2,
      recordedMicroUsd: null,
      state: 'open',
      accountDeleted: false,
      sha256: callDigest(CALLS[1]),
    });
    assert.equal(entries[2].accountDeleted, true);
    const text = JSON.stringify(picturePart(entriesOf(CALLS)));
    for (const secret of ['call-', 'user-', hash('user-a'), hash('user-b')]) {
      assert.equal(text.includes(secret), false);
    }
  });

  it('has a digest that changes with each thing that never changes, and with nothing else', () => {
    const [call] = CALLS;
    for (const change of [
      { number: 2 },
      { callId: 'call-2' },
      { month: 0 },
      { kind: 'other' },
      { reserved: 101 },
      { ownerHash: hash('user-b') },
    ]) {
      assert.notEqual(callDigest({ ...call, ...change }), callDigest(call), JSON.stringify(change));
    }
    assert.equal(callDigest({ ...call, recorded: 70, state: 'open' }), callDigest(call));
  });

  it('is read back, and refused when anything in it is missing or changed', () => {
    const part = picturePart(entriesOf(CALLS));
    assert.deepEqual(readPicturePart(JSON.parse(JSON.stringify(part)), counts), part.entries);
    assert.deepEqual(readPicturePart(picturePart([]), NO_PICTURES), []);
    const signed = (change) => picturePart(change(structuredClone(part.entries)));
    const set = (index, values) => (entries) => {
      Object.assign(entries[index], values);
      return entries;
    };
    for (const [what, damaged, its = counts] of [
      ['absent', undefined],
      ['a list', []],
      ['another version', { ...part, version: 2 }],
      ['no digest', { ...part, sha256: undefined }],
      [
        'a changed row under the old digest',
        { ...part, entries: signed(set(0, { recordedMicroUsd: 1 })).entries },
      ],
      ['a row less', signed((entries) => entries.slice(0, 2))],
      ['a gap', signed(set(1, { number: 4 }))],
      ['another order', signed((entries) => entries.reverse())],
      ['an unknown state', signed(set(0, { state: 'done' }))],
      ['an amount of an open call', signed(set(1, { recordedMicroUsd: 1 }))],
      ['no amount of a finished call', signed(set(0, { recordedMicroUsd: null }))],
      ['a cancelled call with a cost', signed(set(2, { recordedMicroUsd: 1 }))],
      ['a mark that is not one', signed(set(0, { accountDeleted: 0 }))],
      ['a row without its digest', signed(set(0, { sha256: 'x' }))],
      ['no counts', part, null],
      ...PICTURE_TABLES.flatMap((table) =>
        [undefined, null, -1, 0.5, 2 ** 53, '0'].map((count) => [
          `${table}: ${count}`,
          part,
          { ...counts, [table]: count },
        ])
      ),
      ['no row of the place', part, { ...counts, 'public.image_ai_call_place': 0 }],
      ['two rows of the place', part, { ...counts, 'public.image_ai_call_place': 2 }],
      ['counts of another copy', part, { ...counts, 'public.image_ai_calls': 4 }],
    ]) {
      assert.equal(readPicturePart(damaged, its), null, what);
    }
  });
});

describe('INV-4', () => {
  const brokenOf = (before, now, rest) =>
    checkPictureCalls(entriesOf(before), report(now, rest)).broken;
  const STATES = {
    open: OPEN,
    'settled 60': { state: 'settled', recorded: 60 },
    'settled 200': { state: 'settled', recorded: 200 },
    'unknown 100': { state: 'unknown', recorded: 100 },
    cancelled: { state: 'cancelled', recorded: 0 },
  };
  const allowed = {
    open: Object.keys(STATES),
    'settled 60': ['settled 60', 'settled 200'],
    'settled 200': ['settled 200'],
    'unknown 100': ['unknown 100', 'settled 200'],
    cancelled: ['cancelled'],
  };
  for (const [from, targets] of Object.entries(allowed)) {
    it(`${from} may become ${targets.join(', ')} and nothing else`, () => {
      for (const to of Object.keys(STATES)) {
        const broken = brokenOf([other(1, STATES[from])], [other(1, STATES[to])]);
        assert.equal(broken, targets.includes(to) ? 0 : 1, to);
      }
    });
  }

  it('counts every row that is missing or not allowed once', () => {
    const four = [1, 2, 3, 4].map((number) => other(number));
    const without = (...gone) => four.filter(({ number }) => !gone.includes(number));
    for (const [what, now, broken, rest] of [
      ['nothing', four, 0],
      ['in the middle', without(2), 1],
      ['at the end', without(4), 1],
      ['at the end with new ones after it', [...without(4), other(5), other(6)], 1],
      ['its number given again', [...without(4), other(4, { callId: 'new' })], 1],
      ['two', without(1, 4), 2],
      ['all', [], 4],
      ['a number twice', [...four, other(4, { callId: 'new' })], 1],
      ['a number below one', [...four, other(0)], 1],
      ['an attempt without a call', four, 2, { attemptsWithoutCall: 2 }],
      ['a month below its calls', four, 1, { months: new Map([[MONTH, 239]]) }],
      ['a month exactly at its calls', four, 0, { months: new Map([[MONTH, 240]]) }],
      ['no month', four, 1, { months: new Map() }],
      ['a new row that is wrong in itself', [...four, other(5, { state: 'unknown' })], 1],
      ['a running call with an amount', [...four, other(5, { state: 'open', recorded: 1 })], 1],
      [
        'a cancelled call with an amount',
        [...four, other(5, { state: 'cancelled', recorded: 1 })],
        1,
      ],
      ['a reservation below zero', [...four, other(5, { reserved: -1 })], 1],
      ['an unknown state', [...four, other(5, { state: 'done' })], 1],
      ['an unknown kind', [...four, other(5, { kind: 'text' })], 1],
    ]) {
      assert.equal(brokenOf(four, now, rest), broken, what);
    }
  });

  it('binds a personal call to its account and attempt, and only that', () => {
    const gone = { accountDeleted: true, accountExists: false, attempt: 'none' };
    const alive = personal(1, 'user-a');
    for (const [what, now, broken] of [
      ['the account is gone', { ...alive, ...gone }, 0],
      ['the attempt is gone, the account is not', { ...alive, attempt: 'none' }, 1],
      ['the same with a false mark', { ...alive, attempt: 'none', accountDeleted: true }, 1],
      ['a false mark beside the attempt', { ...alive, accountDeleted: true }, 1],
      ['the account is gone without the mark', { ...alive, ...gone, accountDeleted: false }, 1],
      ['the account is gone, its attempt is not', { ...alive, ...gone, attempt: 'owner' }, 1],
      ['the same without the mark', { ...alive, accountExists: false }, 1],
      ['the attempt of somebody else', { ...alive, attempt: 'other' }, 1],
      ['no owner', { ...alive, ownerHash: null }, 1],
      ['another living owner', personal(1, 'user-b'), 1],
    ]) {
      assert.equal(brokenOf([alive], [now]), broken, what);
    }
    const deleted = { ...alive, ...gone };
    assert.equal(brokenOf([deleted], [deleted]), 0);
    assert.equal(brokenOf([deleted], [alive]), 1, 'the mark is never taken back');
    assert.equal(
      brokenOf([deleted], [{ ...deleted, accountExists: true }]),
      1,
      'an account with the id of a deleted one'
    );
    for (const change of [
      { ownerHash: hash('user-a') },
      { accountDeleted: true },
      { attempt: 'other' },
    ]) {
      assert.equal(brokenOf([], [other(1, change)]), 1, `other: ${JSON.stringify(change)}`);
    }
  });
});

describe('the list of tables that lose rows by design', () => {
  it('has the drafts, the saved pictures and the attempts, and not the record or the place', () => {
    const listed = Object.fromEntries(
      RETENTION_TABLES.map(({ table, hours, deletedBy }) => [table, hours ?? deletedBy])
    );
    assert.equal(listed['public.personal_emoji_drafts'], 24);
    assert.equal(listed['public.personal_emojis'], 'user');
    assert.equal(listed['public.personal_emoji_attempts'], 'user');
    assert.equal(listed['public.own_product_saves'], 'user');
    assert.equal('public.image_ai_calls' in listed, false);
    assert.equal('public.image_ai_call_place' in listed, false);
    assert.equal('public.ai_monthly_budgets' in listed, false);
  });
});

let sandbox;
let clock;
let saved;
const db = syntheticDatabase();
const run = (pictures, { allowRowDrop = false, extra = {} } = {}) => {
  clock += 1;
  const state = { months: [[MONTH, 10_000]], ...pictures };
  return runWithFake(
    sandbox,
    db,
    { BACKUP_ENCRYPT: '0', FAKE_PICTURES: JSON.stringify(state), ...extra },
    new Date(NOW.getTime() + clock * 60_000),
    { allowRowDrop }
  );
};
const metaFile = (name) => path.join(sandbox.backupDir, 'meta', name);
const recordFile = (name) => metaFile(`${name}.json`);
const readRecord = (name) => JSON.parse(readFileSync(recordFile(name), 'utf8'));
const newest = () => listCopies(sandbox.backupDir).at(-1);
const files = () =>
  readdirSync(sandbox.backupDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && ![LOCK_NAME, 'README.txt'].includes(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, 'utf8')]);
async function published(pictures, options) {
  const result = await run(pictures, options);
  assert.equal(result.key, undefined);
  assert.equal(result.exit, EXIT.ok);
  return readRecord(result.name);
}
// With and without the option: the same message, and every file as it was.
async function refused(pictures, key, count = null, extra = {}) {
  for (const allowRowDrop of [false, true]) {
    const earlier = files();
    const result = await run(pictures, { allowRowDrop, extra });
    assert.deepEqual([result.key, result.exit], [key, EXIT.failed]);
    assert.deepEqual(files(), earlier, 'nothing is published, written or removed');
    const message = MESSAGES[key] + (count === null ? '' : ` (${count})`);
    assert.equal(readStatus(sandbox).trimEnd().split('\t').at(-1), message);
  }
}
const START = { months: [[MONTH, 500]] };

describe('the start of the check', () => {
  beforeEach(() => {
    sandbox = makeSandbox();
    clock = 0;
    mkdirSync(sandbox.backupDir);
  });
  afterEach(() => sandbox.cleanup());

  // The two copies that the code of #272 leaves: its mark and no part of the calls.
  function copiesOf272() {
    for (const name of seedBackups(sandbox.backupDir, 2, { checked: true, encrypted: false })) {
      const { pictureCalls: _, ...record } = readRecord(name);
      writeFileSync(recordFile(name), JSON.stringify({ ...record, verify: 'ok-families' }));
    }
    writeFileSync(metaFile(FAMILY_STATE_NAME), '{"version":1}');
  }

  it('an empty database starts it after copies of #272, and paid texts do not hinder it', async () => {
    copiesOf272();
    const record = await published(START);
    assert.equal(record.verify, VERIFY_PICTURES);
    assert.deepEqual(record.pictureCalls, picturePart([]));
    assert.equal(readFileSync(metaFile(PICTURE_STATE_NAME), 'utf8'), '{"version":1}');
    const next = await published({ calls: [personal(1, 'user-a', OPEN)] });
    assert.equal(next.pictureCalls.entries.length, 1);
  });

  for (const [what, pictures] of [
    ['a call', { calls: [other(1)] }],
    ['a saved picture', { saved: 1 }],
    ['an attempt', { orphans: 1 }],
  ]) {
    it(`a database with ${what} does not, also when all copies and state files are gone`, async () => {
      await refused(pictures, 'pictureStart');
      copiesOf272();
      await refused(pictures, 'pictureStart');
      assert.equal(existsSync(metaFile(PICTURE_STATE_NAME)), false);
    });
  }

  it('a database without the tables stops the run: the migration is not applied', async () => {
    copiesOf272();
    const extra = {
      FAKE_IDENTITIES: 'public.image_ai\tid text NO',
      FAKE_COUNTS: '{"public.image_ai":0}',
    };
    await refused({}, 'pictureTable', null, extra);
    const result = await runWithFake(sandbox, db, { BACKUP_ENCRYPT: '0', ...extra }, undefined, {
      retentionTables: RETENTION_TABLES,
    });
    assert.equal(result.key, 'retentionTables');
  });

  for (const place of [0, 2]) {
    it(`a place with ${place} rows stops the first run`, async () => {
      await refused({ place }, 'picturePlace', `строк: ${place}`);
      copiesOf272();
      await refused({ place }, 'picturePlace', `строк: ${place}`);
      assert.equal(existsSync(metaFile(PICTURE_STATE_NAME)), false);
    });
  }

  for (const table of PICTURE_TABLES) {
    it(`a database without ${table} stops the first run`, async () => {
      await refused({ lacks: table }, 'pictureTable');
      copiesOf272();
      await refused({ lacks: table }, 'pictureTable');
      assert.equal(existsSync(metaFile(PICTURE_STATE_NAME)), false);
    });
  }

  // A copy of the code of #272, with these counts in place of those of the new tables.
  const recount = (change) => {
    copiesOf272();
    for (const name of listCopies(sandbox.backupDir)) {
      const { counts, ...record } = readRecord(name);
      change(counts, name === newest());
      writeFileSync(recordFile(name), JSON.stringify({ ...record, counts }));
    }
  };
  const NEW = PICTURE_TABLES.filter((table) => table !== 'public.ai_monthly_budgets');
  const drop =
    (...tables) =>
    (counts) =>
      tables.forEach((table) => delete counts[table]);
  const put = (table, count) => (counts) => (counts[table] = count);
  for (const [what, change] of [
    ['from before the migration', drop(...NEW)],
    ['from before the migration, without the months too', drop(...PICTURE_TABLES)],
    ['made after the migration, with nothing in it', () => {}],
    ['made after the migration, with a month', put('public.ai_monthly_budgets', 1)],
  ]) {
    it(`earlier copies ${what} do not hinder the start, and are no beginning of its history`, async () => {
      recount(change);
      const record = await published(START);
      assert.deepEqual(record.pictureCalls, picturePart([]));
    });
  }
  for (const [what, change] of [
    ['a call', put('public.image_ai_calls', 1)],
    ['an attempt', put('public.personal_emoji_attempts', 1)],
    ['a saved picture', put('public.personal_emojis', 1)],
    ['no row of the place', put('public.image_ai_call_place', 0)],
    ['two rows of the place', put('public.image_ai_call_place', 2)],
    ...PICTURE_TABLES.map((table) => [`no count of ${table}`, drop(table)]),
    ['only one of the new tables', drop(...PICTURE_TABLES.slice(1))],
  ]) {
    it(`an earlier copy that shows ${what} stops the start, also when nothing is there now`, async () => {
      recount(change);
      await refused(START, 'pictureEarlier');
      rmSync(sandbox.backupDir, { recursive: true });
      recount((counts, last) => last || change(counts)); // the older of the two alone
      await refused(START, 'pictureEarlier');
      rmSync(sandbox.backupDir, { recursive: true });
      recount((counts, last) => last && change(counts)); // the newer of the two alone
      await refused(START, 'pictureEarlier');
      assert.deepEqual(readDockerLog(sandbox), []);
      assert.equal(existsSync(metaFile(PICTURE_STATE_NAME)), false);
    });
  }

  it('drafts and months in an earlier copy are no calls', () => {
    const counts = {
      ...NO_PICTURES,
      'public.personal_emoji_drafts': 3,
      'public.ai_monthly_budgets': 2,
    };
    assert.equal(allowsStart(new Map(Object.entries(counts))), true);
  });

  it('a run killed between its publication and the state file started the check', async () => {
    const file = path.join(sandbox.repo, 'scripts', 'backup', 'pipeline.mjs');
    const source = readFileSync(file, 'utf8');
    const anchor = '  if (onPublished) onPublished(name);\n';
    assert.equal(source.split(anchor).length, 2);
    const env = envFor(sandbox, db, { BACKUP_ENCRYPT: '0' });
    writeFileSync(file, source.replace(anchor, "  process.kill(process.pid, 'SIGKILL');\n"));
    assert.notEqual((await runCli(env, [], { cli: sandbox.cli })).code, EXIT.ok);
    writeFileSync(file, source);
    assert.equal(readRecord(newest()).verify, VERIFY_PICTURES);
    assert.equal(existsSync(metaFile(PICTURE_STATE_NAME)), false);
    const calls = { calls: [other(2)], months: [[MONTH, 500]] };
    const next = await runCli({ ...env, FAKE_PICTURES: JSON.stringify(calls) }, [], {
      cli: sandbox.cli,
    });
    assert.equal(next.stdout, `backup: ${MESSAGES.pictureRows} (строк: 1)\n`, 'not a start');
    assert.equal(readFileSync(metaFile(PICTURE_STATE_NAME), 'utf8'), '{"version":1}');
  });

  it('an encrypted copy is confirmed only with the new mark and complete data', async () => {
    const [name] = seedBackups(sandbox.backupDir, 1, {
      checked: true,
      recipientFile: sandbox.recipientFile,
    });
    const record = readRecord(name);
    const { pictureCalls, ...without } = record;
    const state = metaFile(ENCRYPTED_CONFIRM_STATE_NAME);
    const recounted = (table, count) => ({
      ...record,
      counts: { ...record.counts, [table]: count },
    });
    for (const [what, damaged, key] of [
      ['the mark of #272', { ...without, verify: 'ok-families' }, 'confirmUnchecked'],
      ['the mark of #265', { ...without, verify: 'ok-references' }, 'confirmUnchecked'],
      ['no part', without, 'pictureRecord'],
      [
        'an unknown version',
        { ...record, pictureCalls: { ...pictureCalls, version: 2 } },
        'pictureRecord',
      ],
      [
        'a call less',
        { ...record, counts: { ...record.counts, 'public.image_ai_calls': 1 } },
        'pictureRecord',
      ],
      ['no row of the place', recounted('public.image_ai_call_place', 0), 'pictureRecord'],
      ...PICTURE_TABLES.map((table) => [table, recounted(table, undefined), 'pictureRecord']),
      // Not from before the migration: its counts have the new tables.
      ['a copy between', { ...without, verify: 'ok-families' }, 'confirmUnchecked'],
    ]) {
      writeFileSync(recordFile(name), JSON.stringify(damaged));
      const result = await runConfirmWithFake(sandbox, name);
      assert.deepEqual([result.ok, result.key], [false, key], what);
      assert.equal(existsSync(state), false, what);
    }
    writeFileSync(recordFile(name), JSON.stringify(record));
    assert.equal((await runConfirmWithFake(sandbox, name)).ok, true);
    assert.equal(existsSync(state), true);
  });
});

describe('after the start', () => {
  const BASE = { calls: [personal(1, 'user-a'), other(2, OPEN)], saved: 1 };
  before(async () => {
    sandbox = makeSandbox();
    clock = 0;
    saved = path.join(sandbox.root, 'saved');
    await published(START);
    await published(BASE);
    cpSync(sandbox.backupDir, saved, { recursive: true });
  });
  beforeEach(() => {
    rmSync(sandbox.backupDir, { recursive: true, force: true });
    cpSync(saved, sandbox.backupDir, { recursive: true });
    rmSync(sandbox.logFile, { force: true });
  });
  after(() => sandbox.cleanup());

  it('a lost call, a lost picture and a bad report stop every run', async () => {
    await refused({ ...BASE, calls: BASE.calls.slice(0, 1) }, 'pictureRows', 'строк: 1');
    await refused({ ...BASE, broken: 3 }, 'pictureReferences', 3);
    await refused({}, 'pictureRows', 'строк: 2'); // before the guard of 20%, which would say less
    for (const place of [0, 2]) {
      await refused({ ...BASE, place }, 'picturePlace', `строк: ${place}`);
    }
    for (const table of PICTURE_TABLES) {
      await refused({ ...BASE, lacks: table }, 'pictureTable');
    }
    for (const text of ['missing', '', 'no-table\n']) {
      await refused(BASE, 'verify', null, { FAKE_PICTURE_REPORT: text });
    }
  });

  const rewrite = (change) => () => {
    const file = recordFile(newest());
    const record = JSON.parse(readFileSync(file, 'utf8'));
    change(record);
    writeFileSync(file, JSON.stringify(record));
  };
  const state = () => metaFile(PICTURE_STATE_NAME);
  const dropCopies = () => {
    for (const name of listCopies(sandbox.backupDir)) {
      rmSync(path.join(sandbox.backupDir, name));
      rmSync(recordFile(name));
    }
  };
  for (const [what, damage, key] of [
    [
      'the record of the newest copy is gone',
      () => rmSync(recordFile(newest())),
      'missingMetadata',
    ],
    ['its part of the calls is gone', rewrite((r) => delete r.pictureCalls), 'pictureRecord'],
    [
      'its count of the place is 0',
      rewrite((r) => (r.counts['public.image_ai_call_place'] = 0)),
      'pictureRecord',
    ],
    ...PICTURE_TABLES.map((table) => [
      `it has no count of ${table}`,
      rewrite((r) => delete r.counts[table]),
      'pictureRecord',
    ]),
    [
      'it has the mark and nothing of the new tables: damaged, not from before the migration',
      rewrite((r) => {
        delete r.pictureCalls;
        for (const table of PICTURE_TABLES) delete r.counts[table];
      }),
      'pictureRecord',
    ],
    ['a call is missing in it', rewrite((r) => r.pictureCalls.entries.pop()), 'pictureRecord'],
    ['its part of the families is gone', rewrite((r) => delete r.families), 'familyRecord'],
    [
      'the newest copy has the mark of #272',
      rewrite((r) => (r.verify = 'ok-families')),
      'pictureProtection',
    ],
    [
      'the newest copy has an unknown mark',
      rewrite((r) => (r.verify = 'ok-later')),
      'corruptBackup',
    ],
    ['all copies are gone and the state files are there', dropCopies, 'familyProtection'],
    [
      'all copies are gone and only the new state file is there',
      () => {
        dropCopies();
        rmSync(metaFile(FAMILY_STATE_NAME));
      },
      'pictureProtection',
    ],
    [
      'the state file has an unknown version',
      () => writeFileSync(state(), '{"version":2}'),
      'pictureState',
    ],
    ['the state file is empty', () => writeFileSync(state(), ''), 'pictureState'],
    [
      'the state file is a directory',
      () => {
        rmSync(state());
        mkdirSync(state());
      },
      'pictureState',
    ],
    ['the state file is gone and there are calls', () => rmSync(state()), 'pictureStateLost'],
  ]) {
    it(`${what}: every run stops before the dump`, async () => {
      damage();
      await refused(BASE, key);
      assert.deepEqual(readDockerLog(sandbox), []);
    });
  }
});
