// The check of families (AGE-2097, the addendum on family removals, FR-3 and FR-5): the report and the
// digest as pure functions, and AC-3 and AC-4 through the pipeline with the fake docker. The same
// comparison on real PostgreSQL 17 is in integration.test.mjs, and the report of real marks of the
// site in src/lib/family/removals-backup.integration.test.ts.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
  VERIFY_PICTURES,
} from '../constants.mjs';
import {
  compareFamilies,
  familyPart,
  marksDigest,
  parseFamilyReport,
  readFamilyPart,
} from '../families.mjs';
import { RETENTION_TABLES } from '../retention-tables.mjs';
import { stamp } from '../storage.mjs';
import {
  envFor,
  FAKE_DOCKER,
  listCopies,
  makeSandbox,
  NO_FAMILIES,
  NOW,
  readDockerLog,
  readStatus,
  runCli,
  runConfirmWithFake,
  runWithFake,
  seedBackups,
  syntheticDatabase,
} from './helpers.mjs';

const MARK = Object.freeze({
  familyId: 'fam-1',
  number: 1,
  id: 'mark-1',
  reason: 'left',
  familyEnded: false,
  members: 1,
  lists: 2,
  items: 3,
  events: 4,
  notifications: 5,
  products: 6,
  createdAt: 1_798_000_000_123,
});
const line = (...fields) => `${JSON.stringify(fields)}\n`;
const markLine = (mark) => line('mark', ...Object.values(mark));
const countsOf = (values) =>
  new Map(Object.entries({ ...NO_FAMILIES, ...values }).map(([table, n]) => [table, n]));

describe('the report of the families', () => {
  const FAMILY = line('family', 'fam-1', 2, 1, 4, 3, 0, 1);
  const SOUND = FAMILY + markLine(MARK) + line('end', 1, 1, 1);
  const COUNTS = countsOf({
    'public.families': 1,
    'public.family_members': 2,
    'public.family_lists': 1,
    'public.family_items': 4,
    'public.family_events': 3,
    'public.family_removals': 1,
  });

  it('is read in any order of its lines', () => {
    const expected = parseFamilyReport(SOUND, COUNTS);
    assert.deepEqual([...expected.keys()], ['fam-1']);
    assert.deepEqual(expected.get('fam-1').marks, [MARK]);
    assert.deepEqual(expected.get('fam-1').rows, {
      families: 1,
      members: 2,
      lists: 1,
      items: 4,
      events: 3,
      notifications: 0,
      products: 1,
    });
    assert.deepEqual(
      parseFamilyReport(line('end', 1, 1, 1) + markLine(MARK) + FAMILY, COUNTS),
      expected
    );
  });

  it('says that there is no table only when the counts have none either', () => {
    const without = new Map(COUNTS);
    without.delete('public.family_removals');
    assert.equal(parseFamilyReport('no-table\n', without), null);
    assert.throws(() => parseFamilyReport('no-table\n', COUNTS));
  });

  for (const [what, text, counts = COUNTS] of [
    ['empty', ''],
    ['only a line break', '\n'],
    ['cut in a line', SOUND.slice(0, -1)],
    ['without its end', FAMILY + markLine(MARK)],
    ['with two ends', SOUND + line('end', 1, 1, 1)],
    ['without the family', markLine(MARK) + line('end', 1, 1, 1)],
    ['without the family, and the end agrees', markLine(MARK) + line('end', 0, 0, 1)],
    ['without the mark, and the end agrees', FAMILY + line('end', 1, 1, 0)],
    ['with another number of products', FAMILY + markLine(MARK) + line('end', 1, 2, 1)],
    ['with a repeated family', FAMILY + SOUND],
    ['with an unknown line', SOUND + line('note', 1)],
    ['with a line that is not JSON', `${SOUND}ERROR\n`],
    ['with a negative number', SOUND.replace('"fam-1",2,1,4', '"fam-1",-2,1,4')],
    ['with a number as text', SOUND.replace('"fam-1",2,1,4', '"fam-1","2",1,4')],
    ['with an unknown reason', SOUND.replace('"left"', '"other"')],
    ['with a mark that lacks its time', SOUND.replace(',1798000000123', '')],
    ['that disagrees with the counts', SOUND, countsOf({ 'public.families': 1 })],
  ]) {
    it(`is refused ${what}, and is never "no families"`, () => {
      assert.throws(() => parseFamilyReport(text, counts), { name: 'Error' });
    });
  }
});

describe('the digest of the marks (N1)', () => {
  const second = { ...MARK, number: 2, id: 'mark-2', reason: 'list_deleted' };

  it('does not depend on the order of keys, and names one order of the marks', () => {
    const reversed = Object.fromEntries(Object.entries(MARK).reverse());
    assert.equal(marksDigest([MARK, second]), marksDigest([reversed, second]));
    assert.notEqual(marksDigest([MARK, second]), marksDigest([second, MARK]));
    // Stored in the records of the copies: another value here means that they all become unreadable.
    assert.equal(
      marksDigest([MARK]),
      '4d1cd4e7255958c7154a5dc6d87807c44c0d5d7aa2bdc2c2a9bed8920f768a47'
    );
  });

  it('changes when any single field changes', () => {
    const good = marksDigest([MARK, second]);
    for (const [field, value] of Object.entries(MARK)) {
      const other =
        typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : `${value}x`;
      assert.notEqual(marksDigest([{ ...MARK, [field]: other }, second]), good, field);
    }
  });
});

describe('the family part of a record', () => {
  const rows = { families: 1, members: 2, lists: 0, items: 0, events: 1, notifications: 0 };
  const counts = {
    ...NO_FAMILIES,
    'public.families': 1,
    'public.family_members': 2,
    'public.family_events': 1,
    'public.family_removals': 1,
  };
  const entry = {
    id: 'fam-1',
    state: 'present',
    rows: { ...rows, products: 3 },
    marks: 1,
    marksSha256: marksDigest([MARK]),
  };
  const good = familyPart([entry]);

  it('is read back, and refused when anything in it is missing or changed', () => {
    assert.deepEqual(readFamilyPart(good, counts), [entry]);
    const change = (patch) => familyPart([{ ...entry, ...patch }]);
    const bad = {
      absent: undefined,
      'another version': { ...good, version: 2 },
      'no entries': { ...good, entries: undefined },
      'an entry less': { ...good, entries: [] },
      'an entry less with a right digest': familyPart([]),
      'an entry twice': familyPart([entry, entry]),
      'a number changed': { ...good, entries: [{ ...entry, rows: { ...entry.rows, items: 1 } }] },
      'products changed': {
        ...good,
        entries: [{ ...entry, rows: { ...entry.rows, products: 2 } }],
      },
      'a number absent': change({ rows }),
      'an unknown state': change({ state: 'gone' }),
      'an ended family with rows': change({ state: 'ended' }),
      'no digest of the marks': change({ marksSha256: '' }),
      'another number of marks': change({ marks: 2 }),
    };
    for (const [what, part] of Object.entries(bad)) {
      assert.equal(readFamilyPart(part, counts), null, what);
    }
  });
});

describe('the comparison', () => {
  it('no number of an accepted loss comes back as a loss', () => {
    const empty = { families: 0, members: 0, lists: 0, items: 0, events: 0, notifications: 0 };
    const accepted = {
      id: 'fam-1',
      state: 'accepted',
      rows: { ...empty, products: 0 },
      marks: 1,
      marksSha256: marksDigest([MARK]),
    };
    const now = new Map([['fam-1', { rows: accepted.rows, marks: [MARK] }]]);
    const result = compareFamilies([accepted], now);
    assert.deepEqual([result.history, result.lost, result.entries], [0, 0, [accepted]]);
  });

  it('no family table is in the list of tables that lose rows by design', () => {
    const listed = RETENTION_TABLES.map(({ table }) => table);
    for (const table of [...Object.keys(NO_FAMILIES), 'public.products']) {
      assert.equal(listed.includes(table), false, table);
    }
  });
});

// What the database has at the time of a copy, in the words of FAKE_FAMILIES.
const family = (id, rest = {}) => ({
  id,
  members: 2,
  lists: 3,
  items: 10,
  events: 5,
  notifications: 4,
  products: 2,
  ...rest,
});
const rowsOf = ({ id: _id, ...rows }) => rows;
const ending = (row, number, rest = {}) => ({
  familyId: row.id,
  number,
  reason: 'left',
  familyEnded: true,
  ...rowsOf(row),
  ...rest,
});
const without = (state, id) => ({
  ...state,
  families: state.families.filter((row) => row.id !== id),
});
const withMarks = (state, ...marks) => ({ ...state, marks: [...state.marks, ...marks] });

const A = family('fam-a');
const B = family('fam-b');
const OLD = family('fam-old');
const B_MARK = { familyId: B.id, number: 1, reason: 'list_deleted', lists: 1, items: 2 };
const OLD_MARKS = [
  { familyId: OLD.id, number: 1, reason: 'item_removed', items: 1 },
  ending(OLD, 2),
];
// The newest copy before every case: two families that stay and one that ended before.
const BASE = { families: [A, B], marks: [B_MARK, ...OLD_MARKS] };

let sandbox;
let clock;
let saved;
const db = syntheticDatabase();

const PRODUCTS = 'public.products';
const at = (step) => new Date(NOW.getTime() + step * 60_000);
const run = (state, { products = 100, allowRowDrop = false, extra = {}, when = null } = {}) => {
  clock += 1;
  return runWithFake(
    sandbox,
    db,
    {
      BACKUP_ENCRYPT: '0',
      FAKE_IDENTITIES: `${PRODUCTS}\tid text NO`,
      FAKE_COUNTS: JSON.stringify({ [PRODUCTS]: products }),
      FAKE_FAMILIES: JSON.stringify(state),
      ...extra,
    },
    when ?? at(clock),
    { allowRowDrop }
  );
};
const recordFile = (name) => path.join(sandbox.backupDir, 'meta', `${name}.json`);
const readRecord = (name) => JSON.parse(readFileSync(recordFile(name), 'utf8'));
const stateFile = () => path.join(sandbox.backupDir, 'meta', FAMILY_STATE_NAME);
const newest = () => listCopies(sandbox.backupDir).at(-1);
// Every file of the directory with its bytes, except the lock and the barrier.
const files = () =>
  readdirSync(sandbox.backupDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && ![LOCK_NAME, 'README.txt'].includes(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, 'utf8')]);

function assertNoIds(what) {
  assert.doesNotMatch(readStatus(sandbox), /fam-|mark-|fam_/, what);
}
async function assertRefused(state, key, options = {}) {
  const earlier = files();
  const result = await run(state, options);
  const what = `${key} ${JSON.stringify(options)}`;
  assert.equal(result.key, key, what);
  assert.notEqual(result.exit, EXIT.ok, what);
  assert.deepEqual(files(), earlier, `nothing is published, written or removed: ${what}`);
  assertNoIds(what);
  return readStatus(sandbox).trimEnd().split('\n').at(-1);
}
async function assertPublished(state, options = {}) {
  const result = await run(state, options);
  assert.equal(result.key, undefined);
  assert.equal(result.exit, EXIT.ok);
  assert.equal(newest(), result.name);
  assertNoIds('published');
  return readRecord(result.name);
}
const stateOf = (record, id) => record.families.entries.find((entry) => entry.id === id)?.state;
const always = async (state, key, options = {}) => {
  await assertRefused(state, key, options);
  await assertRefused(state, key, { ...options, allowRowDrop: true });
};

const endA = (state = BASE) => withMarks(without(state, A.id), ending(A, 1));
const items = (row, by) => ({ ...row, items: row.items - by });

// Every case starts from the same copies, made by the pipeline itself.
function fromBase() {
  before(async () => {
    sandbox = makeSandbox();
    clock = 0;
    saved = path.join(sandbox.root, 'saved');
    await assertPublished({ families: [], marks: [] });
    await assertPublished({ families: [A, B, OLD], marks: [B_MARK] });
    const record = await assertPublished(BASE);
    assert.equal(stateOf(record, OLD.id), 'ended');
    cpSync(sandbox.backupDir, saved, { recursive: true });
  });
  beforeEach(() => {
    rmSync(sandbox.backupDir, { recursive: true, force: true });
    cpSync(saved, sandbox.backupDir, { recursive: true });
    rmSync(sandbox.statusFile, { force: true });
  });
  after(() => sandbox.cleanup());
}

describe('AC-3: a lawful end, and rows that are gone (step 2)', () => {
  fromBase();

  it('a: a family that ended lawfully is published without a confirmation', async () => {
    const old = listCopies(sandbox.backupDir);
    const record = await assertPublished(endA(), { products: 98 });
    assert.equal(record.verify, VERIFY_PICTURES);
    assert.equal('confirmedRowDrops' in record, false);
    assert.deepEqual(
      record.families.entries.map(({ id, state, marks }) => [id, state, marks]),
      [
        ['fam-a', 'ended', 1],
        ['fam-b', 'present', 1],
        ['fam-old', 'ended', 2],
      ]
    );
    assert.equal(listCopies(sandbox.backupDir).includes(old[0]), false, 'the rotation goes on');
    // Only numbers and ids of families: every key of the part is one of these.
    const keys = new Set();
    JSON.stringify(record.families, (key, value) => (keys.add(key), value));
    const known = ['version', 'sha256', 'entries', 'id', 'state', 'rows', 'marks', 'marksSha256'];
    const columns = Object.keys({ families: 1, ...rowsOf(A) });
    assert.deepEqual(
      [...keys].filter((key) => key && !/^\d+$/.test(key)).sort(),
      [...known, ...columns].sort()
    );
  });

  it('a: what goes with one member of a family that stays is published too', async () => {
    const less = family('fam-a', { members: 1, lists: 2, items: 7, events: 6, notifications: 2 });
    const mark = { familyId: A.id, number: 1, reason: 'removed', members: 1, lists: 1, items: 3 };
    const state = { families: [less, B], marks: [...BASE.marks, { ...mark, notifications: 2 }] };
    assert.equal(stateOf(await assertPublished(state), A.id), 'present');
  });

  // Step 2. The families that lost rows, the tables, and what the record says after a confirmation.
  const ALL =
    'families, family_events, family_items, family_lists, family_members, family_notifications, products';
  const STEP_2 = {
    'b: the rows of a family are gone without a mark': [without(BASE, A.id), 1, ALL, 'accepted'],
    'c: one is gone without a mark and another one lawfully': [
      withMarks(without(without(BASE, A.id), B.id), ending(B, 2)),
      1,
      ALL,
      'accepted',
    ],
    'd: as c, and new families hide the numbers': [
      ((state) => ({
        ...state,
        families: ['fam-x', 'fam-y', 'fam-z'].map((id) => family(id, { items: 30 })),
      }))(withMarks(without(without(BASE, A.id), B.id), ending(B, 2))),
      1,
      ALL,
      'accepted',
    ],
    'e: one item of a family that stays is gone': [
      { ...BASE, families: [items(A, 1), B] },
      1,
      'family_items',
      'present',
    ],
    'f: rows are gone, and then the family ends lawfully': [
      withMarks(without(BASE, A.id), ending(items(A, 3), 1)),
      1,
      'family_items',
      'ended',
    ],
  };
  for (const [what, [state, lost, tables, becomes]] of Object.entries(STEP_2)) {
    it(`${what}: refused, and only a confirmation accepts it`, async () => {
      const status = await assertRefused(state, 'familyRows');
      assert.ok(
        status.endsWith(`\t${MESSAGES.familyRows} (таблицы: ${tables}; семей: ${lost})`),
        status
      );
      const record = await assertPublished(state, { allowRowDrop: true });
      assert.equal(stateOf(record, A.id), becomes);
      assert.deepEqual(
        record.confirmedRowDrops,
        tables.split(', ').map((table) => `public.${table}`)
      );
      // The confirmation is for one copy. The next one compares with the accepted state.
      const next = await assertPublished(state);
      assert.equal('confirmedRowDrops' in next, false);
      assert.equal(stateOf(next, A.id), becomes);
    });
  }

  // The counterpart of "the tables of the families (AGE-2097)" in pipeline.test.mjs, which has the guard
  // of 20% before the start: after it only the marks decide, whatever the share of the lost rows is.
  // The numbers are the loss in family A; the two families have twice the rows of A together.
  for (const [column, large] of [
    ['members', 1],
    ['lists', 3],
    ['items', 10],
    ['events', 5],
    ['notifications', 4],
  ]) {
    it(`family_${column}: a large loss with a mark is published, one row without it is refused`, async () => {
      const less = (by) => [{ ...A, [column]: A[column] - by }, B];
      assert.ok(large > 0.2 * 2 * A[column], 'above the guard of 20%');
      for (const by of new Set([1, large])) {
        const status = await assertRefused({ ...BASE, families: less(by) }, 'familyRows');
        assert.ok(status.endsWith(`(таблицы: family_${column}; семей: 1)`), status);
      }
      const mark = { familyId: A.id, number: 1, reason: 'left', [column]: large };
      const record = await assertPublished(withMarks({ ...BASE, families: less(large) }, mark));
      assert.equal('confirmedRowDrops' in record, false);
    });
  }

  it('an accepted family that comes back is compared again', async () => {
    await assertPublished(without(BASE, A.id), { allowRowDrop: true });
    assert.equal(stateOf(await assertPublished(BASE), A.id), 'present');
    await assertRefused(without(BASE, A.id), 'familyRows');
  });
});

describe('AC-3: the history of the marks (step 1)', () => {
  fromBase();

  // Step 1. An old mark of a family that stays (its only one) and of one that ended (the first).
  const damaged = {
    'is lost': (marks, index) => marks.filter((_, i) => i !== index),
    'is changed with the same sums': (marks, index) =>
      marks.map((mark, i) => (i === index ? { ...mark, reason: 'removed' } : mark)),
    'has another time': (marks, index) =>
      marks.map((mark, i) => (i === index ? { ...mark, createdAt: 1_798_000_000_999 } : mark)),
    'is replaced by a new one': (marks, index) =>
      marks.map((mark, i) => (i === index ? { ...mark, id: 'mark-new' } : mark)),
  };
  for (const [who, index, own] of [
    [B.id, 0, { familyId: B.id, number: 2, reason: 'item_removed', items: 1 }],
    [OLD.id, 1, null],
  ]) {
    for (const [what, damage] of Object.entries(damaged)) {
      it(`g: an old mark of ${who} ${what}: nothing accepts it, alone or with new lawful marks`, async () => {
        const marks = damage(BASE.marks, index);
        const status = await (async () => {
          await always({ ...BASE, marks }, 'familyHistory');
          return readStatus(sandbox).trimEnd().split('\n').at(-1);
        })();
        assert.ok(status.endsWith(`\t${MESSAGES.familyHistory} (семей: 1)`), status);
        await always(endA({ ...BASE, marks }), 'familyHistory', { products: 98 });
        if (own) {
          const less = { families: [A, items(B, 1)], marks: [...marks, own] };
          await always(less, 'familyHistory');
        }
      });
    }
  }
});

describe('AC-3: other breaks of the history, the present guard and a bad report', () => {
  fromBase();

  const HISTORY = {
    'an ended family has a new mark': withMarks(BASE, {
      familyId: OLD.id,
      number: 3,
      reason: 'left',
      members: 1,
    }),
    'an ended family is there again': { ...BASE, families: [A, B, OLD] },
    'the ending is not the last mark': withMarks(without(BASE, A.id), ending(A, 1), {
      familyId: A.id,
      number: 2,
      reason: 'left',
      members: 1,
    }),
    'a family that has its ending is still there': withMarks(BASE, ending(A, 1)),
    'the marks of a family start at 2': withMarks(BASE, {
      familyId: A.id,
      number: 2,
      reason: 'item_removed',
      items: 1,
    }),
    'a family that no copy has seen has marks, no rows and no ending': withMarks(BASE, {
      familyId: 'fam-new',
      number: 1,
      reason: 'left',
      members: 1,
    }),
  };
  for (const [what, state] of Object.entries(HISTORY)) {
    it(`step 1 refuses: ${what}`, () => always(state, 'familyHistory'));
  }

  it('step 1 comes before step 2 and before the guard of 20%', async () => {
    const state = { families: [B], marks: BASE.marks.slice(1) };
    await always(state, 'familyHistory', { products: 10 });
  });

  it('h: products above 20% stop at the present guard, and the confirmation accepts them', async () => {
    const state = endA();
    const status = await assertRefused(state, 'drop', { products: 70 });
    assert.ok(status.endsWith(`\t${MESSAGES.drop}`), status);
    const record = await assertPublished(state, { products: 70, allowRowDrop: true });
    assert.deepEqual(record.confirmedRowDrops, [PRODUCTS]);
    assert.equal(stateOf(record, A.id), 'ended');
  });

  for (const [what, extra] of [
    ['is missing', { FAKE_FAMILY_REPORT: 'missing' }],
    ['is empty', { FAKE_FAMILY_REPORT: '' }],
    ['says that there are no families', { FAKE_FAMILY_REPORT: line('end', 0, 0, 0) }],
    ['says that there is no table', { FAKE_FAMILY_REPORT: 'no-table\n' }],
  ]) {
    it(`a report that ${what} is a failed verification`, async () => {
      for (const allowRowDrop of [false, true]) {
        await assertRefused(BASE, 'verify', { extra, allowRowDrop });
      }
    });
  }
});

// The next comparison must start from the copy that was published last. Whatever the rotation keeps for
// the change to encryption, it never removes the copy of its own run.
describe('the copy published last is the one the next run compares with', () => {
  const EMPTY = { families: [], marks: [] };
  const seedPlain = (count) =>
    seedBackups(sandbox.backupDir, count, { encrypted: false, checked: true });
  const encryptedRun = (keep) => ({
    extra: { BACKUP_ENCRYPT: '1', BACKUP_RETENTION_COUNT: String(keep) },
  });
  const publish = async (state, options) => {
    await assertPublished(state, options);
    return newest();
  };
  const confirm = async (name) =>
    assert.equal((await runConfirmWithFake(sandbox, name, {}, at(clock))).ok, true);
  const copies = () => listCopies(sandbox.backupDir).sort();

  beforeEach(() => {
    sandbox = makeSandbox();
    clock = 0;
  });
  afterEach(() => sandbox.cleanup());

  for (const keep of [1, 2, 3]) {
    for (let plainCount = 1; plainCount <= keep; plainCount += 1) {
      const place = `N=${keep}, ${plainCount} unencrypted`;

      it(`${place}: without a confirmation every new copy stays, with the first one and the unencrypted`, async () => {
        const plain = seedPlain(plainCount);
        const made = [];
        for (let step = 0; step < 3; step += 1) {
          made.push(await publish(EMPTY, encryptedRun(keep)));
          const left = copies();
          for (const name of [...plain, made[0], made.at(-1)]) assert.ok(left.includes(name), name);
          const all = plainCount + made.length;
          assert.equal(left.length, Math.min(all, Math.max(keep, plainCount + 2)));
        }
      });

      for (const which of plainCount === keep ? ['first', 'last'] : ['first']) {
        it(`${place}: after the ${which} encrypted copy is confirmed every new copy stays`, async () => {
          seedPlain(plainCount);
          const made = [];
          for (let step = 0; step < 3; step += 1) {
            made.push(await publish(EMPTY, encryptedRun(keep)));
          }
          const confirmed = which === 'first' ? made[0] : made.at(-1);
          await confirm(confirmed);
          const change = await publish(EMPTY, encryptedRun(keep));
          const left = copies();
          assert.ok(left.includes(confirmed), 'the confirmed copy stays in this run');
          assert.equal(left.length, Math.max(2, Math.min(keep, 4)));
          assert.equal(left.filter((name) => name.endsWith('.dump')).length, 0);
          assert.equal(left.at(-1), change);
          for (let step = 0; step < 2; step += 1) {
            await publish(EMPTY, encryptedRun(keep));
            assert.equal(copies().length, keep, 'the usual limit is back');
          }
        });
      }
    }
  }

  const FAMILIES = { families: [A, B], marks: [] };
  const MARK_A = { familyId: A.id, number: 1, reason: 'item_removed', items: 1 };
  const REMOVED_ONE = { families: [items(A, 1), B], marks: [MARK_A] };
  const MORE_ROWS = { families: [items(A, -5), B], marks: [] };
  for (const [what, keep, confirmedFirst] of [
    ['without a confirmation', 2, false],
    ['after a confirmation with N=1', 1, true],
  ]) {
    for (const [lost, second, third, key] of [
      ['a mark', REMOVED_ONE, FAMILIES, 'familyHistory'],
      ['rows without a mark', MORE_ROWS, FAMILIES, 'familyRows'],
    ]) {
      it(`${what}: ${lost} of the copy before is missed`, async () => {
        seedPlain(keep);
        // Only the exit is looked at here: the comparison itself has to notice the loss.
        const passes = async (state) =>
          assert.equal((await run(state, encryptedRun(keep))).exit, EXIT.ok);
        await passes(FAMILIES);
        if (confirmedFirst) await confirm(newest());
        await passes(second);
        await assertRefused(third, key, encryptedRun(keep));
        if (key === 'familyHistory') await always(third, key, encryptedRun(keep));
        await passes(second);
      });
    }
  }
});

describe('a record whose copy is gone', () => {
  const EMPTY = { families: [], marks: [] };
  beforeEach(async () => {
    sandbox = makeSandbox();
    clock = 0;
    await assertPublished(EMPTY);
    await assertPublished(EMPTY);
    rmSync(sandbox.logFile, { force: true });
  });
  afterEach(() => sandbox.cleanup());

  it('of the newest copy: every run stops before the dump, and the record stays', async () => {
    rmSync(path.join(sandbox.backupDir, newest()));
    await always(EMPTY, 'newestLost');
    assert.deepEqual(readDockerLog(sandbox), []);
  });

  it('of an older copy, as an interrupted rotation leaves it: the next run goes on and removes it', async () => {
    const [older] = listCopies(sandbox.backupDir);
    rmSync(path.join(sandbox.backupDir, older));
    await assertPublished(EMPTY);
    assert.equal(existsSync(recordFile(older)), false);
  });
});

describe('a clock that went back', () => {
  const EMPTY = { families: [], marks: [] };
  beforeEach(async () => {
    sandbox = makeSandbox();
    clock = 5;
    await assertPublished(EMPTY);
    await assertPublished(EMPTY);
    rmSync(sandbox.logFile, { force: true });
  });
  afterEach(() => sandbox.cleanup());

  // The copies are of 6 and 7 minutes after NOW; a name has whole seconds.
  for (const [what, time] of [
    ['before the newest copy', at(6.5)],
    ['before every copy', at(-1)],
    ['the time of the newest copy', at(7)],
    ['the same second', new Date(at(7).getTime() + 999)],
  ]) {
    for (const encrypt of ['0', '1']) {
      it(`${what}, encryption ${encrypt}: stops before the dump and changes nothing`, async () => {
        const earlier = files();
        const extra = { BACKUP_ENCRYPT: encrypt, BACKUP_RETENTION_COUNT: '3' };
        for (const allowRowDrop of [false, true]) {
          const result = await run(EMPTY, { extra, allowRowDrop, when: time });
          assert.deepEqual([result.key, result.exit], ['clockBack', EXIT.failed]);
          assert.deepEqual(files(), earlier);
        }
        assert.deepEqual(readDockerLog(sandbox), []);
        assert.ok(readStatus(sandbox).trimEnd().endsWith(`\t${MESSAGES.clockBack}`));
      });
    }
  }

  it('one second later is enough', async () => {
    const result = await run(EMPTY, { when: new Date(at(7).getTime() + 1000) });
    assert.equal(result.exit, EXIT.ok);
    assert.equal(newest(), result.name);
  });

  it('a later copy that appears during the run stops it before the publication', async () => {
    const dir = sandbox.backupDir;
    const [from] = listCopies(dir);
    const late = `clickmoji-${stamp(at(60))}.dump`;
    const spare = path.join(sandbox.root, 'spare');
    writeFileSync(spare, readFileSync(path.join(dir, from)));
    writeFileSync(`${spare}.json`, JSON.stringify({ ...readRecord(from), name: late }));
    const wrapper = path.join(sandbox.root, 'docker-late');
    writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ "$1" = start ]; then cp '${spare}' '${path.join(dir, late)}'; cp '${spare}.json' '${recordFile(late)}'; fi\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`,
      { mode: 0o755 }
    );
    const before = files().length;
    const result = await run(EMPTY, { when: at(8), extra: { BACKUP_DOCKER_BIN: wrapper } });
    assert.equal(result.key, 'clockBack');
    assert.ok(readDockerLog(sandbox).length > 0, 'the dump was made');
    assert.equal(files().length, before + 2, 'only what the test put there is new');
  });
});

describe('AC-4: the start of the check, and that it is never left', () => {
  const NOTHING = { families: [], marks: [] };
  const NO_TABLE = {
    FAKE_IDENTITIES: `${PRODUCTS}\tid text NO\npublic.families\tid text NO`,
    FAKE_COUNTS: JSON.stringify({ [PRODUCTS]: 100, 'public.families': 0 }),
  };

  describe('before the first protected copy', () => {
    beforeEach(() => {
      sandbox = makeSandbox();
      clock = 0;
      seedBackups(sandbox.backupDir, 2, { encrypted: false, startDay: 1 });
    });
    const each = (name, body) =>
      it(name, async () => {
        try {
          await body();
        } finally {
          sandbox.cleanup();
        }
      });

    each('a database without families starts it', async () => {
      const record = await assertPublished(NOTHING);
      assert.equal(record.verify, VERIFY_PICTURES);
      assert.deepEqual(record.families, familyPart([]));
      assert.equal(readFileSync(stateFile(), 'utf8'), '{"version":1}');
      assert.equal(statSync(stateFile()).mode & 0o777, 0o600);
      // From now on the first family is only a new family.
      assert.equal(stateOf(await assertPublished({ families: [A], marks: [] }), A.id), 'present');
    });

    const later = { familyId: OLD.id, number: 1, reason: 'left', members: 1, familyEnded: true };
    for (const [what, state, key, extra] of [
      ['a family', { families: [A], marks: [] }, 'familyStart'],
      ['a mark alone', { families: [], marks: [later] }, 'familyStart'],
      ['no table of the marks', NOTHING, 'familyTable', NO_TABLE],
      ['a product of no family', NOTHING, 'verify', { FAKE_FAMILY_REPORT: line('end', 0, 1, 0) }],
    ]) {
      each(`a database with ${what} does not`, async () => {
        await always(state, key, { extra });
        assert.equal(existsSync(stateFile()), false);
      });
    }

    each('the guard of 20% covers the family tables too', async () => {
      const name = newest();
      const counts = { ...readRecord(name).counts, 'public.families': 5 };
      writeFileSync(recordFile(name), JSON.stringify({ ...readRecord(name), counts }));
      await assertRefused(NOTHING, 'drop');
    });

    each('a state file without any marked copy stops every run', async () => {
      writeFileSync(stateFile(), '{"version":1}', { mode: 0o600 });
      await always(NOTHING, 'familyProtection');
      assert.deepEqual(readDockerLog(sandbox), [], 'before the dump');
    });
  });

  describe('after it', () => {
    const START = { families: [A, B], marks: [B_MARK] };
    before(async () => {
      sandbox = makeSandbox();
      clock = 0;
      saved = path.join(sandbox.root, 'saved');
      await assertPublished(NOTHING);
      await assertPublished(START);
      cpSync(sandbox.backupDir, saved, { recursive: true });
    });
    beforeEach(() => {
      rmSync(sandbox.backupDir, { recursive: true, force: true });
      cpSync(saved, sandbox.backupDir, { recursive: true });
    });
    after(() => sandbox.cleanup());

    it('a database without the table of the marks is refused', () =>
      always(NOTHING, 'familyTable', { extra: NO_TABLE }));

    const rewrite = (change) => () => {
      const file = recordFile(newest());
      const record = JSON.parse(readFileSync(file, 'utf8'));
      change(record);
      writeFileSync(file, JSON.stringify(record));
    };
    for (const [what, damage, key] of [
      [
        'the record of the newest copy is gone',
        () => rmSync(recordFile(newest())),
        'missingMetadata',
      ],
      ['its family part is gone', rewrite((r) => delete r.families), 'familyRecord'],
      ['a family is missing in it', rewrite((r) => r.families.entries.pop()), 'familyRecord'],
      [
        'a number is missing in it',
        rewrite((r) => delete r.families.entries[0].rows.items),
        'familyRecord',
      ],
      [
        'a number in it is another one',
        rewrite((r) => (r.families.entries[0].rows.items = 1)),
        'familyRecord',
      ],
      [
        'its family part has an unknown version',
        rewrite((r) => (r.families.version = 2)),
        'familyRecord',
      ],
      [
        'the newest copy has the mark of #265',
        rewrite((r) => (r.verify = 'ok-references')),
        'familyProtection',
      ],
      ['the newest copy has the first mark', rewrite((r) => (r.verify = 'ok')), 'familyProtection'],
      [
        'the newest copy has an unknown mark',
        rewrite((r) => (r.verify = 'ok-later')),
        'corruptBackup',
      ],
      [
        'the state file has an unknown version',
        () => writeFileSync(stateFile(), '{"version":2}'),
        'familyState',
      ],
      ['the state file is empty', () => writeFileSync(stateFile(), ''), 'familyState'],
      [
        'the state file is a directory',
        () => {
          rmSync(stateFile());
          mkdirSync(stateFile());
        },
        'familyState',
      ],
      [
        'all copies are gone and the state file is there',
        () => {
          for (const name of listCopies(sandbox.backupDir)) {
            rmSync(path.join(sandbox.backupDir, name));
            rmSync(recordFile(name));
          }
        },
        'familyProtection',
      ],
    ]) {
      it(`${what}: every run stops before the dump`, async () => {
        damage();
        rmSync(sandbox.logFile, { force: true });
        await always(START, key);
        assert.deepEqual(readDockerLog(sandbox), []);
      });
    }

    it('a state file that was removed is written again, and the copy is compared as always', async () => {
      const again = async (state) => {
        rmSync(stateFile());
        return run(state);
      };
      const old = listCopies(sandbox.backupDir);
      const lost = await again(without(START, A.id));
      assert.equal(lost.key, 'familyRows');
      assert.deepEqual(listCopies(sandbox.backupDir), old);
      assert.equal(readFileSync(stateFile(), 'utf8'), '{"version":1}', 'also by a refused run');
      assert.equal((await again(START)).exit, EXIT.ok);
      assert.equal(readFileSync(stateFile(), 'utf8'), '{"version":1}');
    });
  });

  it('an encrypted copy is confirmed only with complete data of the families', async () => {
    sandbox = makeSandbox();
    try {
      const options = { checked: true, recipientFile: sandbox.recipientFile };
      const [name] = seedBackups(sandbox.backupDir, 1, options);
      const record = readRecord(name);
      const state = path.join(sandbox.backupDir, 'meta', ENCRYPTED_CONFIRM_STATE_NAME);
      const { families, ...without } = record;
      for (const [what, damaged] of [
        ['absent', without],
        ['of an unknown version', { ...record, families: { ...families, version: 2 } }],
        ['that lacks a family', { ...record, counts: { ...record.counts, 'public.families': 1 } }],
      ]) {
        writeFileSync(recordFile(name), JSON.stringify(damaged));
        const result = await runConfirmWithFake(sandbox, name);
        assert.deepEqual([result.ok, result.key], [false, 'familyRecord'], what);
        assert.equal(existsSync(state), false, what);
      }
      writeFileSync(recordFile(name), JSON.stringify(record));
      assert.equal((await runConfirmWithFake(sandbox, name)).ok, true);
      assert.equal(existsSync(state), true);
    } finally {
      sandbox.cleanup();
    }
  });

  it('a run killed between its publication and the state file started the check', async () => {
    sandbox = makeSandbox();
    clock = 0;
    try {
      const file = path.join(sandbox.repo, 'scripts', 'backup', 'pipeline.mjs');
      const source = readFileSync(file, 'utf8');
      const anchor = '  if (onPublished) onPublished(name);\n';
      assert.equal(source.split(anchor).length, 2);
      const env = envFor(sandbox, db, { BACKUP_ENCRYPT: '0' });
      writeFileSync(file, source.replace(anchor, "  process.kill(process.pid, 'SIGKILL');\n"));
      assert.notEqual((await runCli(env, [], { cli: sandbox.cli })).code, EXIT.ok);
      writeFileSync(file, source);
      const [first] = listCopies(sandbox.backupDir);
      assert.equal(readRecord(first).verify, VERIFY_PICTURES);
      assert.equal(existsSync(stateFile()), false);
      const mark = { familyId: A.id, number: 2, reason: 'left', members: 1 };
      const state = { families: [A], marks: [mark] };
      const refused = await runCli(
        { ...env, FAKE_FAMILIES: JSON.stringify(state) },
        ['--allow-row-drop'],
        { cli: sandbox.cli }
      );
      assert.equal(refused.code, EXIT.failed);
      assert.match(refused.stdout, /шаг 1/, 'compared with the copy, not taken for a start');
      assert.equal(readFileSync(stateFile(), 'utf8'), '{"version":1}');
    } finally {
      sandbox.cleanup();
    }
  });
});
