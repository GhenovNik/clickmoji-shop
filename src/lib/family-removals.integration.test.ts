// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAMILY_TABLES,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  url,
  type Row,
} from '@/test/family-harness';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/email', async (original) =>
  (await import('@/test/family-harness')).mailMock(original as () => Promise<object>)
);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

const REASONS = [
  'left',
  'removed',
  'account_deleted',
  'list_deleted',
  'item_removed',
  'product_deleted',
];
const NUMBERS = ['members', 'lists', 'items', 'events', 'notifications', 'products'];

// AGE-2097, FR-1 and AC-1 of the addendum on family removals: the table of marks and its rules. What
// the application writes into it is in `family/removals.integration.test.ts`. Opt-in and destructive, see `@/test/family-harness`.
describe.skipIf(!url)('the marks of family removals on disposable PostgreSQL', () => {
  let h: ReturnType<typeof openFamilyDatabase>;

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
  });
  const clear = () => h.db.$executeRaw`TRUNCATE TABLE family_removals`;
  beforeEach(async () => {
    await h.seedPeople();
    await clear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });

  /** Writes the first mark of a family, of one removed item, changed by `values`. */
  const mark = (values: Row = {}) => {
    const row: Row = {
      id: 'mark',
      familyId: 'fam',
      number: 1,
      reason: 'left',
      familyEnded: false,
      ...values,
    };
    if (!NUMBERS.some((name) => name in values)) row.items = 1;
    const columns = Object.keys(row).map((name) => Prisma.raw(`"${name}"`));
    return h.db.$executeRaw`INSERT INTO family_removals (${Prisma.join(columns)})
      VALUES (${Prisma.join(Object.values(row))})`;
  };
  const marks = async () => (await h.stateOf()).family_removals;
  const refused = async (values: Row, reason: string) => {
    const before = await marks();
    const message = await mark(values).then(
      () => 'NOT REFUSED',
      (error) => `${String(error)} ${JSON.stringify(error)}`
    );
    expect(message).toContain(reason);
    expect(await marks()).toEqual(before);
  };

  it('has exactly the columns, the constraints and the indexes of FR-1', async () => {
    const columns = await h.db.$queryRaw<Row[]>`
      SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull AS required, pg_get_expr(d.adbin, d.adrelid) AS "default"
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.family_removals'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`;
    const column = (name: string, type: string, value: string | null = null) => ({
      name,
      type,
      required: true,
      default: value,
    });
    expect(columns).toEqual([
      column('id', 'text'),
      column('familyId', 'text'),
      column('number', 'integer'),
      column('reason', 'text'),
      column('familyEnded', 'boolean'),
      ...NUMBERS.map((name) => column(name, 'integer', '0')),
      column('createdAt', 'timestamp(3) without time zone', 'CURRENT_TIMESTAMP'),
    ]);

    // Every constraint on the table or pointing to it, so a foreign key in either direction fails.
    const constraints = await h.db.$queryRaw<{ name: string; type: string; valid: boolean }[]>`
      SELECT conname::text AS name, contype::text AS type, convalidated AS valid FROM pg_constraint
      WHERE 'public.family_removals'::regclass IN (conrelid, confrelid)
      ORDER BY conname COLLATE "C"`;
    expect(constraints).toEqual([
      { name: 'family_removals_not_empty_check', type: 'c', valid: true },
      { name: 'family_removals_not_negative_check', type: 'c', valid: true },
      { name: 'family_removals_number_check', type: 'c', valid: true },
      { name: 'family_removals_pkey', type: 'p', valid: true },
      { name: 'family_removals_reason_check', type: 'c', valid: true },
    ]);
    const indexes = await h.db.$queryRaw<{ definition: string }[]>`
      SELECT indexdef AS definition FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'family_removals' ORDER BY indexname COLLATE "C"`;
    expect(indexes.map(({ definition }) => definition)).toEqual([
      'CREATE UNIQUE INDEX "family_removals_familyId_number_key" ON public.family_removals USING btree ("familyId", number)',
      'CREATE UNIQUE INDEX family_removals_one_ending_per_family_idx ON public.family_removals USING btree ("familyId") WHERE "familyEnded"',
      'CREATE UNIQUE INDEX family_removals_pkey ON public.family_removals USING btree (id)',
    ]);
    const triggers = await h.db.$queryRaw<Row[]>`
      SELECT tgname::text AS name FROM pg_trigger WHERE tgrelid = 'public.family_removals'::regclass`;
    expect(triggers).toEqual([]);
  });

  it('counts nothing that the writer does not name', async () => {
    await mark();
    expect(await marks()).toEqual([
      {
        id: 'mark',
        familyId: 'fam',
        number: 1,
        reason: 'left',
        familyEnded: false,
        members: 0,
        lists: 0,
        items: 1,
        events: 0,
        notifications: 0,
        products: 0,
        createdAt: expect.any(String),
      },
    ]);
  });

  it.each(REASONS)('accepts the reason %s', async (reason) => {
    await mark({ reason });
    expect(await marks()).toMatchObject([{ reason }]);
  });

  it.each(['', 'LEFT', 'left ', 'member_left', 'family_ended', 'other'])(
    'refuses the unknown reason "%s"',
    async (reason) => {
      await refused({ reason }, 'family_removals_reason_check');
    }
  );

  it.each(NUMBERS)('takes %s from 0 up, and one row is enough', async (name) => {
    // The other numbers hold a removed row, so only the sign can refuse this one.
    const others = Object.fromEntries(NUMBERS.map((other) => [other, 1]));
    await refused({ ...others, [name]: -1 }, 'family_removals_not_negative_check');
    await mark({ ...others, [name]: 0, id: 'zero', number: 1 });
    await mark({ [name]: 1, id: 'one', number: 2 });
    // Six of them do not fit an integer together.
    const most = Object.fromEntries(NUMBERS.map((other) => [other, 2 ** 31 - 1]));
    await mark({ ...most, id: 'max', number: 3 });
    expect(await marks()).toHaveLength(3);
  });

  it.each([false, true])('refuses a mark without a removed row, familyEnded %s', async (ended) => {
    const none = Object.fromEntries(NUMBERS.map((name) => [name, 0]));
    await refused({ ...none, familyEnded: ended }, 'family_removals_not_empty_check');
  });

  it('refuses a number that is 0, negative or missing', async () => {
    await refused({ number: 0 }, 'family_removals_number_check');
    await refused({ number: -1 }, 'family_removals_number_check');
    await refused({ number: null }, '23502');
    // Not named at all: there is no default to fall back on.
    const absent = h.db
      .$executeRaw`INSERT INTO family_removals (id, "familyId", reason, "familyEnded", items)
      VALUES ('mark', 'fam', 'left', false, 1)`;
    await expect(absent).rejects.toThrow('23502');
    expect(await marks()).toEqual([]);
  });

  it('takes a number once in a family, and the same number in another family', async () => {
    await mark({ id: 'first' });
    await refused({ id: 'again' }, 'family_removals_familyId_number_key');
    await mark({ id: 'second', number: 2 });
    await mark({ id: 'other', familyId: 'other' });
    expect((await marks()).map((row) => [row.id, row.familyId, row.number]).sort()).toEqual([
      ['first', 'fam', 1],
      ['other', 'other', 1],
      ['second', 'fam', 2],
    ]);
  });

  it('lets a family end once, after any number of other marks', async () => {
    await mark({ id: 'first' });
    await mark({ id: 'second', number: 2 });
    await mark({ id: 'end', number: 3, familyEnded: true });
    await refused(
      { id: 'end-again', number: 4, familyEnded: true },
      'family_removals_one_ending_per_family_idx'
    );
    await mark({ id: 'other-end', familyId: 'other', familyEnded: true });
    expect(await marks()).toHaveLength(4);
  });

  it('keeps the mark after the last member has left and the family is deleted', async () => {
    const familyId = await makeFamily('anna');
    await makeList('anna', 'К покупке', ['apple', 'pear']);
    await makeList('anna', 'Черновик', ['plum'], { publish: false });
    await h.familyProduct(familyId);
    await mark({ familyId, items: 4 });
    const before = await h.stateOf();
    expect(before.families).toHaveLength(1);
    expect(before.products.filter((row) => row.familyId === familyId)).toHaveLength(1);

    const anna = familyApi('anna');
    const question = await anna.leave();
    expect(question.body.code).toBe('CONSENT_REQUIRED');
    expect((await anna.leave(question.body.consent)).status).toBe(200);

    const after = await h.stateOf();
    for (const table of FAMILY_TABLES) expect(after[table], table).toEqual([]);
    expect(after.products.filter((row) => row.familyId !== null)).toEqual([]);
    // The earlier mark is as it was, and the departure has added the one of the ending.
    expect(after.family_removals).toContainEqual(before.family_removals[0]);
    expect(after.family_removals.sort((a, b) => Number(a.number) - Number(b.number))).toMatchObject(
      [
        { familyId, number: 1, items: 4, familyEnded: false },
        { familyId, number: 2, familyEnded: true, members: 1, lists: 2, items: 3, products: 1 },
      ]
    );
  });
});
