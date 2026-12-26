// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { familyApi, makeFamily, makeList, openFamilyDatabase, url } from '@/test/family-harness';
import {
  compareFamilies,
  marksDigest,
  parseFamilyReport,
} from '../../../scripts/backup/families.mjs';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/email', async (original) =>
  (await import('@/test/family-harness')).mailMock(original as () => Promise<object>)
);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

type Mark = Record<string, unknown> & { number: number };
type Families = Map<string, { rows: Record<string, number>; marks: Mark[] }>;

const REPORT = readFileSync('scripts/backup/container/family-report.sql', 'utf8');
const TABLES = [
  'families',
  'family_members',
  'family_lists',
  'family_items',
  'family_events',
  'family_notifications',
  'family_removals',
];

// AGE-2097: what the site writes is what the backup reads, on real PostgreSQL and with the query and
// the comparison of the backup itself.
describe.skipIf(!url)('the marks of the site in the check of the backup', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
  });
  const clear = () => h.db.$executeRaw`TRUNCATE TABLE family_removals`;
  beforeEach(async () => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    await h.seedPeople();
    await clear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });

  /** One independent read, as verify.sh does it, in a session of its own with the given settings. */
  async function read(settings: string[] = [], before: string[] = []): Promise<Families> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      for (const setting of settings) await client.query(`SET ${setting}`);
      await client.query('BEGIN');
      for (const statement of before) await client.query(statement);
      const counts = new Map<string, number>();
      for (const table of TABLES) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM public.${table}`);
        counts.set(`public.${table}`, rows[0].n);
      }
      const { rows } = await client.query({ text: REPORT, rowMode: 'array' });
      return parseFamilyReport(rows.map(([line]) => `${line}\n`).join(''), counts) as Families;
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  }
  const digest = (families: Families, id: string, count?: number) =>
    marksDigest(families.get(id)!.marks.slice(0, count));

  async function familyWithMarks() {
    const family = await makeFamily('anna', 'boris');
    for (const name of ['one', 'two', 'three']) {
      const list = await makeList('anna', name, ['apple', 'pear']);
      expect((await familyApi('anna').deleteList(list)).status).toBe(200);
    }
    await makeList('anna', 'stays', ['plum']);
    return family;
  }

  it('gives the same digest of the same marks in every session, also after new ones (N1)', async () => {
    const family = await familyWithMarks();
    const first = await read();
    expect(first.get(family)!.marks.map(({ number }) => number)).toEqual([1, 2, 3]);
    const settings = [
      `TimeZone = 'Asia/Kathmandu'`,
      `DateStyle = 'German, DMY'`,
      `IntervalStyle = 'sql_standard'`,
      `extra_float_digits = -15`,
      `enable_seqscan = off`,
    ];
    const second = await read(settings);
    expect(digest(second, family)).toBe(digest(first, family));
    expect(second.get(family)).toEqual(first.get(family));

    const more = await makeList('anna', 'four', ['apple']);
    expect((await familyApi('anna').deleteList(more)).status).toBe(200);
    const third = await read(settings);
    expect(third.get(family)!.marks).toHaveLength(4);
    expect(digest(third, family, 3)).toBe(digest(first, family));
    expect(digest(third, family)).not.toBe(digest(first, family));
  });

  it('gives another digest when any single column of a mark changes (N1)', async () => {
    const family = await familyWithMarks();
    const good = digest(await read(), family);
    const columns = await h.db.$queryRaw<{ name: string }[]>`
      SELECT column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'family_removals' ORDER BY 1`;
    const change: Record<string, string> = {
      id: `id || 'x'`,
      familyId: `"familyId" || 'x'`,
      reason: `'left'`,
      familyEnded: 'true',
      createdAt: `"createdAt" + interval '1 millisecond'`,
      number: '40',
    };
    expect(columns).toHaveLength(12);
    for (const { name } of columns) {
      // Seen only by the session that reads, and rolled back after it.
      const other = await read(
        [],
        [
          `UPDATE family_removals SET "${name}" = ${change[name] ?? `"${name}" + 1`}
           WHERE "familyId" = '${family}' AND number = 2`,
        ]
      );
      expect([name, digest(other, family) === good]).toEqual([name, false]);
    }
    expect(digest(await read(), family)).toBe(good);
  });

  it('accepts what the site removes, and refuses the same loss without the site', async () => {
    const family = await familyWithMarks();
    const list = await makeList('boris', 'draft', ['apple', 'pear'], { publish: false });
    const before = compareFamilies([], await read()).entries;
    const against = async () => {
      const { history, lost, entries } = compareFamilies(before, await read());
      return { history, lost, state: entries.find(({ id }) => id === family)?.state };
    };
    expect(await against()).toEqual({ history: 0, lost: 0, state: 'present' });

    const boris = familyApi('boris');
    expect((await boris.leave((await boris.leave()).body.consent)).status).toBe(200);
    expect(await h.db.familyList.findUnique({ where: { id: list } })).toBeNull();
    expect(await against()).toEqual({ history: 0, lost: 0, state: 'present' });

    const anna = familyApi('anna');
    expect((await anna.leave((await anna.leave()).body.consent)).status).toBe(200);
    expect(await against()).toEqual({ history: 0, lost: 0, state: 'ended' });

    // The same end by somebody's hand: the rows go, and nothing says why.
    const other = await makeFamily('anna');
    const seen = compareFamilies([], await read()).entries;
    const byHand = await read([], [`DELETE FROM family_members WHERE "familyId" = '${other}'`]);
    const { history, lost, tables } = compareFamilies(seen, byHand);
    expect([history, lost, tables]).toEqual([
      0,
      1,
      ['families', 'family_events', 'family_members'],
    ]);
  });

  it('accepts a deleted list with its notifications, and refuses the same loss without a mark', async () => {
    const family = await makeFamily('anna', 'boris');
    const list = await makeList('anna', 'supper', ['apple']);
    expect((await familyApi('boris').complete(list)).status).toBe(200);
    const seen = await read();
    expect(seen.get(family)!.rows.notifications).toBe(2);
    const before = compareFamilies([], seen).entries;

    const byHand = await read([], [`DELETE FROM family_notifications WHERE "listId" = '${list}'`]);
    expect(compareFamilies(before, byHand)).toMatchObject({
      lost: 1,
      tables: ['family_notifications'],
    });

    expect((await familyApi('anna').deleteList(list)).status).toBe(200);
    const after = await read();
    expect(after.get(family)!.rows.notifications).toBe(0);
    expect(compareFamilies(before, after)).toMatchObject({ history: 0, lost: 0 });
  });

  it('accepts a deleted product of the family, and refuses the same loss without a mark', async () => {
    const family = await makeFamily('anna', 'boris');
    await h.familyProduct(family);
    await makeList('anna', 'jam', ['fam-jam']);
    const before = compareFamilies([], await read()).entries;
    expect((await read()).get(family)!.rows.products).toBe(1);

    const byHand = await read(
      [],
      [
        `SELECT set_config('clickmoji.family_product_write', '${family}', true)`,
        `DELETE FROM products WHERE id = 'fam-jam'`,
      ]
    );
    expect(compareFamilies(before, byHand)).toMatchObject({ lost: 1, tables: ['products'] });

    expect((await familyApi('boris').deleteProduct('fam-jam')).status).toBe(200);
    const after = await read();
    expect(after.get(family)!.rows.products).toBe(0);
    expect(compareFamilies(before, after)).toMatchObject({ history: 0, lost: 0 });
  });
});
