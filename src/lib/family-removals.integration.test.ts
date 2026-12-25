// @vitest-environment node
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

// AGE-2097, FR-1 and AC-1 of the addendum on family removals: the table of marks exists, and the
// application does not know it. Opt-in and destructive, see `@/test/family-harness`.
describe.skipIf(!url)('the marks of family removals on disposable PostgreSQL', () => {
  let h: ReturnType<typeof openFamilyDatabase>;

  beforeAll(() => {
    h = openFamilyDatabase();
  });
  const clear = () => h.db.$executeRaw`TRUNCATE TABLE family_removals`;
  beforeEach(async () => {
    await h.seedPeople();
    await clear();
  });
  afterAll(async () => {
    // Nothing else empties this table: the other tests of this database expect it as it was.
    if (h) await clear();
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });

  /** Writes a mark of one removed item, changed by `values`. */
  const mark = (values: Row = {}) => {
    const row: Row = { id: 'mark', familyId: 'fam', reason: 'left', familyEnded: false, ...values };
    if (!NUMBERS.some((name) => name in values)) row.items = 1;
    const columns = Object.keys(row).map((name) => Prisma.raw(`"${name}"`));
    return h.db.$executeRaw`INSERT INTO family_removals (${Prisma.join(columns)})
      VALUES (${Prisma.join(Object.values(row))})`;
  };
  const marks = async () => (await h.stateOf()).family_removals;
  const refused = async (values: Row, reason: string) => {
    const message = await mark(values).then(
      () => 'NOT REFUSED',
      (error) => `${String(error)} ${JSON.stringify(error)}`
    );
    expect(message).toContain(reason);
    expect(await marks()).toEqual([]);
  };

  it('has exactly the columns, the constraints and the index of FR-1', async () => {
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
      { name: 'family_removals_pkey', type: 'p', valid: true },
      { name: 'family_removals_reason_check', type: 'c', valid: true },
    ]);
    const indexes = await h.db.$queryRaw<{ definition: string }[]>`
      SELECT indexdef AS definition FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'family_removals' ORDER BY indexname COLLATE "C"`;
    expect(indexes.map(({ definition }) => definition)).toEqual([
      'CREATE INDEX "family_removals_familyId_idx" ON public.family_removals USING btree ("familyId")',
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
    await mark({ ...others, [name]: 0, id: 'zero' });
    await mark({ [name]: 1, id: 'one' });
    // Six of them do not fit an integer together.
    await mark({ ...Object.fromEntries(NUMBERS.map((other) => [other, 2 ** 31 - 1])), id: 'max' });
    expect(await marks()).toHaveLength(3);
  });

  it.each([false, true])('refuses a mark without a removed row, familyEnded %s', async (ended) => {
    const none = Object.fromEntries(NUMBERS.map((name) => [name, 0]));
    await refused({ ...none, familyEnded: ended }, 'family_removals_not_empty_check');
  });

  it('keeps the mark after the last member has left and the family is deleted', async () => {
    const familyId = await makeFamily('anna');
    await makeList('anna', 'К покупке', ['apple', 'pear']);
    await makeList('anna', 'Черновик', ['plum'], { publish: false });
    await h.familyProduct(familyId);
    const numbers = { members: 1, lists: 2, items: 3, events: 1, notifications: 0, products: 1 };
    await mark({ familyId, familyEnded: true, ...numbers });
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
    expect(after.family_removals).toEqual(before.family_removals);
    expect(after.family_removals).toMatchObject([{ familyId, familyEnded: true, ...numbers }]);
  });
});
