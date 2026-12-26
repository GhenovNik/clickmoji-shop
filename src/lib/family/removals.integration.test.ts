// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAMILY_TABLES,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  url,
  type Row,
  type State,
} from '@/test/family-harness';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/email', async (original) =>
  (await import('@/test/family-harness')).mailMock(original as () => Promise<object>)
);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

type Answer = { status: number; body: Record<string, unknown> };
const NUMBERS = {
  members: 'family_members',
  lists: 'family_lists',
  items: 'family_items',
  events: 'family_events',
  notifications: 'family_notifications',
  products: 'products',
} as const;
const idOf = (row: Row) => String(row.id ?? row.userId);

// AGE-2097, FR-2 and AC-2 of the addendum on family removals, on real PostgreSQL and through the real
// routes. What a mark must say is never written here by hand: it is what the database has lost.
describe.skipIf(!url)('the marks of family removals', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const admin = familyApi('admin');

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

  const consentOf = async (ask: () => Promise<Answer>) => {
    const { status, body } = await ask();
    expect([status, body.code]).toEqual([409, 'CONSENT_REQUIRED']);
    return body.consent as string;
  };
  const marksOf = async (familyId: string) =>
    h.db.familyRemoval.findMany({ where: { familyId }, orderBy: { number: 'asc' } });

  /** Rows of the family that were there before and are not now, by the columns of a mark. */
  const lost = (before: State, after: State) => {
    const [was, is] = [h.familyOf(before), h.familyOf(after)];
    const gone = (table: string) => {
      const left = new Set(is[table].map(idOf));
      return was[table].filter((row) => !left.has(idOf(row))).length;
    };
    return {
      ...Object.fromEntries(
        Object.entries(NUMBERS).map(([column, table]) => [column, gone(table)])
      ),
      familyEnded: gone('families') === 1,
    };
  };

  /**
   * One family of anna (organizer) and, unless she is alone, boris. Each has a draft, a published
   * and a completed list, and there is a product of the family. boris has a notification about his
   * own draft, which goes in two ways at once, and anna has one about it too.
   */
  async function household({ alone = false } = {}) {
    const family = await (alone ? makeFamily('anna') : makeFamily('anna', 'boris'));
    const lists: Record<string, string> = {};
    for (const who of alone ? ['anna'] : ['anna', 'boris']) {
      lists[`${who} draft`] = await makeList(who, 'Черновик', ['apple', 'pear'], {
        publish: false,
      });
      lists[`${who} published`] = await makeList(who, 'Общий', ['plum', 'soap', 'lemon']);
      lists[`${who} completed`] = await makeList(who, 'Готовый', ['melon']);
      expect((await familyApi(who).complete(lists[`${who} completed`])).status).toBe(200);
    }
    await h.familyProduct(family);
    const people = alone ? ['anna'] : ['anna', 'boris'];
    await h.db.familyNotification.createMany({
      data: people.flatMap((recipientId) =>
        Object.values(lists).map((listId) => ({ recipientId, listId, event: 'published' }))
      ),
    });
    return { family, lists };
  }

  /** Runs an action that is allowed and compares its mark with the rows that went. */
  async function marked(familyId: string, reason: string, run: () => Promise<Answer>) {
    const before = await h.stateOf();
    expect((await run()).status).toBe(200);
    const after = await h.stateOf();
    const old = before.family_removals.length;
    expect(after.family_removals).toHaveLength(old + 1);
    for (const row of before.family_removals) expect(after.family_removals).toContainEqual(row);
    const marks = await marksOf(familyId);
    const mark = marks.at(-1)!;
    expect(mark).toMatchObject({ reason, number: marks.length, ...lost(before, after) });
    expect(marks.map(({ number }) => number)).toEqual(marks.map((_, index) => index + 1));
    return mark;
  }

  const DEPARTURES = {
    leave: ['left', (id: string) => (c?: unknown) => familyApi(id).leave(c)],
    'the own deletion': [
      'account_deleted',
      (id: string) => (c?: unknown) => familyApi(id).deleteAccount(c),
    ],
    'the deletion by an administrator': [
      'account_deleted',
      (id: string) => (c?: unknown) => admin.deleteUser(id, c),
    ],
  } as const;

  describe.each(Object.entries(DEPARTURES))('%s', (_name, [reason, pick]) => {
    // Leaving has no route while the switch is off; the deletions of an account work in both states.
    it.each(reason === 'left' ? ['1'] : ['1', '0'])(
      'counts what goes with a member while others stay (switch %s)',
      async (flag) => {
        const { family } = await household();
        const act = pick('boris');
        vi.stubEnv('FAMILY_LISTS_ENABLED', flag);
        const consent = await consentOf(() => act());
        expect(await marksOf(family)).toEqual([]); // the question is not an action
        const mark = await marked(family, reason, () => act(consent));
        // boris: his draft with two items, his six notifications of the fixture, the two that the
        // lists of anna made when they were published, and the one of anna about his draft.
        expect(mark).toMatchObject({
          members: 1,
          lists: 1,
          items: 2,
          events: 0,
          notifications: 9,
          products: 0,
          familyEnded: false,
        });
      }
    );

    it.each(reason === 'left' ? ['1'] : ['1', '0'])(
      'counts the whole family with its last member (switch %s)',
      async (flag) => {
        const { family } = await household({ alone: true });
        const act = pick('anna');
        vi.stubEnv('FAMILY_LISTS_ENABLED', flag);
        const mark = await marked(
          family,
          reason,
          await consentOf(() => act()).then((c) => () => act(c))
        );
        expect(mark).toMatchObject({ members: 1, lists: 3, items: 6, products: 1 });
        expect(mark.events).toBeGreaterThan(0);
        expect(mark.familyEnded).toBe(true);
        const after = h.familyOf(await h.stateOf());
        expect(Object.values(after).flat()).toEqual([]);
      }
    );
  });

  it('numbers the marks 1, 2, 3 over every path of one family, to its end', async () => {
    const { family, lists } = await household();
    const { items } = (await anna.list(lists['anna published'])).body.list;
    await marked(family, 'item_removed', () =>
      anna.removeItem(lists['anna published'], items[0].id)
    );
    // The organizer deletes a published and a completed list; a draft goes by its author.
    await marked(family, 'list_deleted', () => anna.deleteList(lists['boris published']));
    await marked(family, 'list_deleted', () => anna.deleteList(lists['boris completed']));
    await marked(family, 'list_deleted', () => boris.deleteList(lists['boris draft']));
    // A member who did not make the product; the items stay, so only the product is counted.
    await marked(family, 'product_deleted', () => boris.deleteProduct('fam-jam'));
    const removal = await consentOf(() => anna.remove('boris'));
    await marked(family, 'removed', () => anna.remove('boris', removal));
    const leaving = await consentOf(() => anna.leave());
    await marked(family, 'left', () => anna.leave(leaving));
    const marks = await marksOf(family);
    expect(marks.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(marks.map(({ familyEnded }) => familyEnded)).toEqual([...Array(6).fill(false), true]);
    // No id of a person, a list or an item and no name: only the id of the family and numbers.
    const text = JSON.stringify(marks);
    for (const word of [
      'anna',
      'boris',
      'Общий',
      'fam-jam',
      ...Object.values(lists),
      items[0].id,
    ]) {
      expect(text).not.toContain(word);
    }
  });

  // The rows here are made by the actions alone, so the numbers are those of real families.
  it('counts the notifications that publishing and completing made, on every path', async () => {
    const family = await makeFamily('anna', 'boris', 'carl');
    const carl = familyApi('carl');
    const completed = async (author: string, buyer?: string) => {
      const listId = await makeList(author, 'Список', ['apple'], { publish: false });
      expect((await familyApi(author).publish(listId, buyer)).status).toBe(200);
      expect((await carl.complete(listId)).status).toBe(200);
      return listId;
    };
    const [forAll, forBoris] = [await completed('anna'), await completed('anna', 'boris')];
    await completed('boris');
    const open = await makeList('carl', 'Открытый', ['pear']);
    expect(await h.db.familyNotification.count()).toBe(3 + 3 + 3 + 2);

    // Read or not, they go with their list.
    const { notifications } = (await boris.notifications()).body;
    await boris.markRead([notifications[0].id]);
    const ofAll = await marked(family, 'list_deleted', () => anna.deleteList(forAll));
    expect(ofAll).toMatchObject({ lists: 1, items: 1, notifications: 3 });
    const ofBoris = await marked(family, 'list_deleted', () => anna.deleteList(forBoris));
    expect(ofBoris.notifications).toBe(3);
    // What is left for boris: the end of his own list, and the open list of carl.
    const removal = await consentOf(() => anna.remove('boris'));
    const left = await marked(family, 'removed', () => anna.remove('boris', removal));
    expect(left).toMatchObject({ members: 1, lists: 0, notifications: 2 });
    const deletion = await consentOf(() => carl.deleteAccount());
    const gone = await marked(family, 'account_deleted', () => carl.deleteAccount(deletion));
    expect(gone.notifications).toBe(1);
    expect((await anna.complete(open)).status).toBe(200);
    const end = await consentOf(() => anna.leave());
    const last = await marked(family, 'left', () => anna.leave(end));
    expect(last).toMatchObject({ familyEnded: true, notifications: 2 });
    expect(await h.db.familyNotification.count()).toBe(0);
  });

  it('counts for one family only, and each family has its own order', async () => {
    const { family } = await household();
    const other = await makeFamily('carl');
    const list = await makeList('carl', 'Карл', ['apple']);
    await marked(other, 'list_deleted', () => familyApi('carl').deleteList(list));
    const consent = await consentOf(() => boris.leave());
    expect((await marked(family, 'left', () => boris.leave(consent))).number).toBe(1);
    const end = await consentOf(() => familyApi('carl').leave());
    const mark = await marked(other, 'left', () => familyApi('carl').leave(end));
    expect(mark).toMatchObject({ number: 2, lists: 0, products: 0, familyEnded: true });
  });

  it('stores the time in UTC, whatever the time zone of the session is', async () => {
    await makeFamily('anna');
    const { recordFamilyRemoval } = await import('./removals');
    const family = (await h.db.family.findFirstOrThrow()).id;
    await h.db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Tokyo'`;
      await recordFamilyRemoval(tx, family, { reason: 'left', userId: 'anna', endsFamily: true });
    });
    const [{ createdAt }] = await marksOf(family);
    expect(Math.abs(createdAt.getTime() - Date.now())).toBeLessThan(60_000);
  });

  describe('no mark', () => {
    const unmarked = async (run: () => Promise<unknown>) => {
      const before = (await h.stateOf()).family_removals;
      await run();
      expect((await h.stateOf()).family_removals).toEqual(before);
    };

    it('of a refused or a repeated action', async () => {
      const { lists } = await household();
      const { items } = (await anna.list(lists['anna completed'])).body.list;
      const statuses: number[] = [];
      const refuse = async (run: () => Promise<Answer>) =>
        unmarked(async () => statuses.push((await run()).status));
      await refuse(() => boris.leave());
      await refuse(() => boris.leave('wrong'));
      await refuse(() => boris.remove('anna'));
      await refuse(() => boris.deleteList(lists['anna published'])); // neither author nor organizer
      await refuse(() => boris.deleteList(lists['anna draft'])); // not visible
      await refuse(() => anna.removeItem(lists['anna completed'], items[0].id));
      await refuse(() => anna.removeItem(lists['anna published'], 'unknown'));
      await refuse(() => anna.deleteProduct('apple'));
      await refuse(() => familyApi('carl').deleteProduct('fam-jam'));
      expect(statuses).toEqual([409, 409, 403, 403, 404, 409, 404, 404, 404]);
      const consent = await consentOf(() => boris.leave());
      expect((await boris.leave(consent)).status).toBe(200);
      expect((await anna.deleteList(lists['anna draft'])).status).toBe(200);
      await refuse(() => boris.leave(consent));
      await refuse(() => anna.deleteList(lists['anna draft']));
      expect(statuses.slice(-2)).toEqual([404, 404]);
    });

    it('of an action that is rolled back after it was written', async () => {
      const { family, lists } = await household();
      const { items } = (await anna.list(lists['anna published'])).body.list;
      const leaving = await consentOf(() => boris.leave());
      const deletion = await consentOf(() => boris.deleteAccount());
      const before = await h.stateOf();
      await h.db.$executeRawUnsafe(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'forced rollback'; END $$`);
      await h.db
        .$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER test_fail AFTER INSERT ON family_removals
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail()`);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        for (const run of [
          () => boris.leave(leaving),
          () => boris.deleteAccount(deletion),
          () => anna.deleteList(lists['anna draft']),
          () => anna.removeItem(lists['anna published'], items[0].id),
          () => anna.deleteProduct('fam-jam'),
        ]) {
          expect((await run()).status).toBe(500);
        }
      } finally {
        log.mockRestore();
        await h.db.$executeRawUnsafe('DROP FUNCTION test_fail() CASCADE');
      }
      expect(await h.stateOf()).toEqual(before);
      await marked(family, 'left', () => boris.leave(leaving));
    });

    it('of a plain DELETE of a membership or of a family: that is a loss for the backup', async () => {
      const { family } = await household();
      await unmarked(() => h.db.$executeRaw`DELETE FROM family_members WHERE "userId" = 'boris'`);
      await unmarked(() =>
        h.db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${family}, true)`;
          await tx.$executeRaw`DELETE FROM families WHERE id = ${family}`;
        })
      );
      const after = await h.stateOf();
      for (const table of FAMILY_TABLES) expect(after[table], table).toEqual([]);
    });
  });

  describe('two requests at the same time', () => {
    it.each(['write first', 'removal first'])('a write and a departure, %s', async (order) => {
      const { family, lists } = await household();
      const consent = await consentOf(() => boris.leave());
      const write = () => boris.add(lists['boris draft'], { productId: 'cherry' });
      const leave = () => boris.leave(consent);
      const before = h.familyOf(await h.stateOf());
      const first = order === 'write first';
      const answers = await h.inOrder(
        'families',
        family,
        ...(first ? [write, leave] : [leave, write])
      );
      expect(answers.map(({ status }) => status)).toEqual(first ? [200, 200] : [200, 404]);
      const [mark] = await marksOf(family);
      const after = h.familyOf(await h.stateOf());
      // The item that was added while the departure waited goes with the draft and is counted.
      expect(mark.items).toBe(
        before.family_items.length + (first ? 1 : 0) - after.family_items.length
      );
      expect(mark.items).toBe(first ? 3 : 2);
    });

    it.each([false, true])('two removals take two numbers, reversed %s', async (reversed) => {
      const { family, lists } = await household();
      const consent = await consentOf(() => boris.deleteAccount());
      const before = await h.stateOf();
      const queue: (() => Promise<Answer>)[] = [
        () => boris.deleteAccount(consent),
        () => anna.deleteList(lists['boris published']),
      ];
      if (reversed) queue.reverse();
      const answers = await h.inOrder('families', family, ...queue);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      const after = await h.stateOf();
      const marks = await marksOf(family);
      expect(marks.map(({ number }) => number)).toEqual([1, 2]);
      // A row that both would take is in one of the two marks.
      const { familyEnded: _ended, ...numbers } = lost(before, after);
      const sum = Object.fromEntries(
        Object.keys(NUMBERS).map((column) => [
          column,
          marks.reduce((total, mark) => total + mark[column as keyof typeof NUMBERS], 0),
        ])
      );
      expect(sum).toEqual(numbers);
    });

    it('a removal and the deletion by the same person leave one mark', async () => {
      const { family } = await household();
      const removal = await consentOf(() => anna.remove('boris'));
      const deletion = await consentOf(() => boris.deleteAccount());
      const answers = await h.inOrder(
        'families',
        family,
        () => anna.remove('boris', removal),
        () => boris.deleteAccount(deletion)
      );
      expect(answers.map(({ status }) => status)).toEqual([200, 409]);
      expect((await marksOf(family)).map(({ reason }) => reason)).toEqual(['removed']);
    });
  });
});
