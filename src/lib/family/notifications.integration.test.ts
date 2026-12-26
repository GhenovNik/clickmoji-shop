// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
} from '@/test/family-harness';
import type { FamilyNotice } from './notifications';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

type Api = ReturnType<typeof familyApi>;
type Answer = { status: number; body: Record<string, unknown> };

// AC-9, FR-13 and the notifications of AC-3 on real PostgreSQL, through the real routes.
describe.skipIf(!url)('the notifications of a family', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const carl = familyApi('carl');
  const admin = familyApi('admin');
  const api: Record<string, Api> = { anna, boris, carl };

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });
  beforeEach(async () => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    await h.seedPeople();
  });

  const draft = (author = 'anna', products = ['apple', 'pear']) =>
    makeList(author, 'На ужин', products, { publish: false });
  /** `boris list_published`, one for each stored row, sorted. */
  const told = async (listId?: string) =>
    (await h.db.familyNotification.findMany({ where: { listId } }))
      .map(({ recipientId, event }) => `${recipientId} ${event}`)
      .sort();
  const shownTo = async (who: Api): Promise<FamilyNotice[]> => {
    const { status, body } = await who.notifications();
    expect(status).toBe(200);
    return body.notifications;
  };
  const ok = async (answer: Promise<Answer>) => expect((await answer).status).toBe(200);
  const DEPARTURES = {
    leaves: (id: string) => (consent?: unknown) => familyApi(id).leave(consent),
    'is removed': (id: string) => (consent?: unknown) => anna.remove(id, consent),
    'deletes the account': (id: string) => (consent?: unknown) =>
      familyApi(id).deleteAccount(consent),
    'is deleted by an administrator': (id: string) => (consent?: unknown) =>
      admin.deleteUser(id, consent),
  };
  /** The request of a departure that has its consent. */
  const agreed = async (run: (consent?: unknown) => Promise<Answer>) => {
    const { body } = await run();
    expect(body.code).toBe('CONSENT_REQUIRED');
    return () => run(body.consent);
  };
  const gone = async (run: (consent?: unknown) => Promise<Answer>) => ok((await agreed(run))());
  const join = async (who: Api) => ok(who.join((await anna.invite()).body.token));
  /** Makes the commit of whatever writes a notification fail. */
  async function withFailingCommit(run: () => Promise<void>) {
    await h.db.$executeRawUnsafe(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'forced rollback'; END $$`);
    await h.db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER test_fail AFTER INSERT
      ON family_notifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      EXECUTE FUNCTION test_fail()`);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await run();
    } finally {
      log.mockRestore();
      await h.db.$executeRawUnsafe('DROP FUNCTION test_fail() CASCADE');
    }
  }

  describe('publishing', () => {
    it.each([
      [['anna'], undefined, []],
      [['anna'], 'anna', []],
      [['anna', 'boris'], undefined, ['boris']],
      [['anna', 'boris'], null, ['boris']],
      [['anna', 'boris'], 'boris', ['boris']],
      [['anna', 'boris'], 'anna', []],
      [['anna', 'boris', 'carl'], undefined, ['boris', 'carl']],
      [['anna', 'boris', 'carl'], 'carl', ['carl']],
      [['anna', 'boris', 'carl'], 'anna', []],
    ])('in the family %j for the buyer %j tells %j', async (family, buyer, expected) => {
      await makeFamily(family[0], ...family.slice(1));
      const listId = await draft();
      expect(await told()).toEqual([]);
      for (let presses = 0; presses < 2; presses += 1) {
        await ok(anna.publish(listId, buyer));
        expect(await told()).toEqual(expected.map((id) => `${id} list_published`));
      }
      const stored = await h.db.familyList.findUniqueOrThrow({ where: { id: listId } });
      expect(stored.assigneeId).toBe(buyer ?? null);
      expect(stored.publishedAt).not.toBeNull();
      // Every member sees the list and its buyer, whoever was told.
      for (const id of family) {
        const { list } = (await api[id].list(listId)).body;
        const [summary] = (await api[id].lists()).body.lists;
        expect(summary.assignee).toEqual(list.assignee);
        expect(list.assignee && [list.assignee.id, list.assignee.me]).toEqual(
          buyer ? [buyer, buyer === id] : null
        );
      }
    });

    it.each([
      ['boris', 'carl'],
      ['carl', 'boris'],
    ])('twice at once has one effect: the first buyer %s stays', async (first, second) => {
      const family = await makeFamily('anna', 'boris', 'carl');
      const listId = await draft();
      const answers = await h.inOrder(
        'families',
        family,
        () => anna.publish(listId, first),
        () => anna.publish(listId, second)
      );
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect(await told()).toEqual([`${first} list_published`]);
      expect((await h.db.familyList.findFirstOrThrow()).assigneeId).toBe(first);
      expect(await h.db.familyEvent.count({ where: { type: 'list_published' } })).toBe(1);
    });

    it('refuses a person who is not in the family, and says nothing about them', async () => {
      const family = await makeFamily('anna', 'boris', 'carl');
      await makeFamily('admin');
      await gone(DEPARTURES.leaves('carl'));
      const listId = await draft();
      const before = await h.stateOf();
      const answers = [];
      // A former member, a member of another family, a person without one, nobody at all.
      for (const id of ['carl', 'admin', 'dora', 'nobody', '', family, 'a\u0000b']) {
        answers.push(await anna.publish(listId, id));
      }
      expect(answers[0]).toEqual({
        status: 404,
        body: {
          error: 'This person is not in the family. Choose the buyer again.',
          code: 'BUYER_NOT_FOUND',
        },
      });
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      for (const value of [5, false, {}, ['boris']]) {
        expect((await anna.publish(listId, value)).body.code).toBe('INVALID_REQUEST');
      }
      expect(await h.stateOf()).toEqual(before);
      await ok(anna.publish(listId, 'boris'));
      // Nor does a published list tell more about such a person.
      expect(await anna.publish(listId, 'carl')).toEqual(answers[0]);
    });

    it('does not take a request it cannot read for one without a buyer', async () => {
      await makeFamily('anna', 'boris');
      const listId = await draft();
      const { POST } = await import('@/app/api/family/lists/[listId]/publish/route');
      const send = (body: string) =>
        as('anna', () =>
          POST(new Request('http://localhost/api', { method: 'POST', body }), {
            params: Promise.resolve({ listId }),
          })
        );
      for (const body of ['{"assigneeId":"boris"', '[]', 'null']) {
        expect((await send(body)).status).toBe(400);
      }
      expect(await told()).toEqual([]);
      expect((await send('')).status).toBe(200);
      expect(await told()).toEqual(['boris list_published']);
    });
  });

  describe('completing', () => {
    // anna is the author.
    it.each([
      [null, 'anna', []],
      [null, 'boris', ['anna']],
      ['boris', 'anna', ['boris']],
      ['boris', 'boris', ['anna']],
      ['boris', 'carl', ['anna', 'boris']],
      ['anna', 'carl', ['anna']],
      ['anna', 'anna', []],
    ])('for the buyer %j by %s tells %j', async (buyer, actor, expected) => {
      await makeFamily('anna', 'boris', 'carl');
      const listId = await draft();
      await ok(anna.publish(listId, buyer));
      const before = await told();
      for (let presses = 0; presses < 2; presses += 1) {
        await ok(api[actor].complete(listId));
        expect(await told()).toEqual(
          [...before, ...expected.map((id) => `${id} list_completed`)].sort()
        );
      }
    });

    it('tells nobody in a family of one', async () => {
      await makeFamily('anna');
      const listId = await draft();
      await ok(anna.publish(listId));
      await ok(anna.complete(listId));
      expect(await told()).toEqual([]);
    });

    it('says how much was bought and by whom', async () => {
      await makeFamily('anna', 'boris', 'carl');
      const listId = await draft('anna', ['apple', 'pear', 'plum', 'cherry', 'melon']);
      await ok(anna.publish(listId, 'boris'));
      const { items } = (await anna.list(listId)).body.list;
      for (const [index, who] of [anna, boris, boris, carl].entries()) {
        await who.update(listId, items[index].id, { isPurchased: true });
      }
      await ok(carl.complete(listId));
      const [notice, ...others] = await shownTo(anna);
      expect(others).toEqual([]);
      const person = (id: string, name: string, me = false) => ({
        id,
        name,
        image: `/avatars/${id}.webp`,
        me,
      });
      expect(notice).toEqual({
        id: expect.any(String),
        event: 'list_completed',
        at: expect.any(Number),
        unread: true,
        list: { id: listId, name: 'На ужин' },
        actor: { id: 'carl', name: 'Carl', image: '/avatars/carl.webp' },
        assignee: null,
        bought: { count: 4, total: 5 },
        buyers: [
          { ...person('boris', 'Boris'), count: 2 },
          { ...person('anna', 'Anna', true), count: 1 },
          { ...person('carl', 'Carl'), count: 1 },
        ],
      });
      expect(Math.abs(notice.at - Date.now())).toBeLessThan(60_000);
      const [completed, published] = await shownTo(boris);
      expect(completed.buyers[0]).toMatchObject({ id: 'boris', me: true });
      expect(published).toMatchObject({
        event: 'list_published',
        actor: { id: 'anna' },
        assignee: person('boris', 'Boris', true),
        bought: null,
        buyers: [],
      });
      // No name in a row, and nothing but the named fields in an answer.
      expect(JSON.stringify(await h.db.familyNotification.findMany())).not.toMatch(
        /Anna|Boris|Carl/
      );
      const text = JSON.stringify((await anna.notifications()).body);
      expect(text).not.toMatch(/@|userId|familyId|recipientId/);
    });

    it.each([
      ['anna', 'boris', ['boris']],
      ['boris', 'anna', ['anna']],
      ['boris', 'carl', ['anna']],
      ['carl', 'boris', ['anna', 'boris']],
    ])('by %s and %s at once tells only %j, of the first', async (first, second, expected) => {
      const family = await makeFamily('anna', 'boris', 'carl');
      const listId = await draft();
      await ok(anna.publish(listId, 'boris'));
      const answers = await h.inOrder(
        'families',
        family,
        () => api[first].complete(listId),
        () => api[second].complete(listId)
      );
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      const rows = await h.db.familyNotification.findMany({ where: { event: 'list_completed' } });
      expect(rows.map(({ recipientId }) => recipientId).sort()).toEqual(expected);
      expect(rows.every(({ actorId }) => actorId === first)).toBe(true);
    });

    // Published by a version without notifications: that is not made up for.
    it('tells about a list that was published before, but only of its end', async () => {
      await makeFamily('anna', 'boris');
      const listId = await draft();
      await ok(anna.publish(listId));
      await h.db.familyNotification.deleteMany({ where: { listId } });
      await ok(anna.publish(listId));
      await shownTo(boris);
      expect(await told()).toEqual([]);
      await ok(boris.complete(listId));
      expect(await told()).toEqual(['anna list_completed']);
    });
  });

  it('leaves nothing after a rollback, and the action can be repeated', async () => {
    await makeFamily('anna', 'boris');
    const listId = await draft();
    const unpublished = await h.stateOf();
    await withFailingCommit(async () => {
      expect((await anna.publish(listId, 'boris')).body.code).toBe('FAMILY_FAILED');
    });
    expect(await h.stateOf()).toEqual(unpublished);
    await ok(anna.publish(listId, 'boris'));
    const published = await h.stateOf();
    await withFailingCommit(async () => {
      expect((await anna.complete(listId)).body.code).toBe('FAMILY_FAILED');
    });
    expect(await h.stateOf()).toEqual(published);
    await ok(anna.complete(listId));
    expect(await told()).toEqual(['boris list_completed', 'boris list_published']);
  });

  it('keeps the first row when there is one already, and the action goes on', async () => {
    await makeFamily('anna', 'boris');
    const listId = await draft();
    const first = await h.db.familyNotification.create({
      data: { recipientId: 'boris', listId, event: 'list_published' },
    });
    await ok(anna.publish(listId));
    expect(await h.db.familyNotification.findMany()).toEqual([first]);
  });

  it('has nothing for changes of a list, "Buy again" and personal lists', async () => {
    await makeFamily('anna', 'boris');
    const listId = await draft();
    await ok(anna.publish(listId, 'boris'));
    const [item] = (await boris.list(listId)).body.list.items;
    await ok(boris.update(listId, item.id, { isPurchased: true }));
    await ok(boris.add(listId, { productId: 'plum' }));
    await ok(boris.removeItem(listId, item.id));
    await ok(boris.complete(listId));
    const { body } = await boris.again(listId);
    // The copy has no buyer until it is published.
    expect((await boris.list(body.id)).body.list.assignee).toBeNull();
    const before = await told();
    expect(before).toEqual(['anna list_completed', 'boris list_published']);

    const personal = await h.db.list.create({
      data: {
        name: 'Мой',
        userId: 'boris',
        isActive: true,
        items: { create: { productId: 'apple' } },
      },
    });
    const { POST } = await import('@/app/api/history/route');
    const completed = await as('boris', () => POST(request('POST', { listId: personal.id })));
    expect(completed.status).toBe(200);
    expect(await h.db.listHistory.count()).toBe(1);
    expect((await boris.publish(personal.id)).status).toBe(404);
    expect(await told()).toEqual(before);
  });

  describe.each(Object.entries(DEPARTURES))('a member who %s', (_name, departure) => {
    it('before the action is told nothing, and it does not fail', async () => {
      await makeFamily('anna', 'boris', 'carl');
      const [published, forBoris] = [await draft(), await draft()];
      const ofBoris = await makeList('boris', 'Бориса', ['apple']);
      await ok(anna.publish(forBoris, 'boris'));
      await gone(departure('boris'));
      await ok(anna.publish(published));
      expect((await anna.publish(await draft(), 'boris')).body.code).toBe('BUYER_NOT_FOUND');
      // The buyer, and the author, are gone while these lists are open.
      const { status, body } = await carl.list(forBoris);
      expect([status, body.list.assignee, body.list.state]).toEqual([200, null, 'published']);
      await ok(carl.complete(forBoris));
      await ok(carl.complete(ofBoris));
      expect(await told()).toEqual([
        'anna list_completed',
        'anna list_published',
        'carl list_published',
        'carl list_published',
      ]);
    });

    it.each(['publish', 'complete'] as const)(
      'while %s waits for the lock is not told',
      async (action) => {
        const family = await makeFamily('anna', 'boris', 'carl');
        const listId = await draft();
        if (action === 'complete') await ok(anna.publish(listId, 'boris'));
        const leave = await agreed(departure('boris'));
        const answers = await h.inOrder('families', family, leave, () => anna[action](listId));
        expect(answers.map(({ status }) => status)).toEqual([200, 200]);
        expect(await told()).toEqual(action === 'publish' ? ['carl list_published'] : []);
      }
    );

    it('while the list is published for this person: nothing is published', async () => {
      const family = await makeFamily('anna', 'boris', 'carl');
      const listId = await draft();
      const leave = await agreed(departure('boris'));
      const answers = await h.inOrder('families', family, leave, () =>
        anna.publish(listId, 'boris')
      );
      expect(answers[1]).toMatchObject({ status: 404, body: { code: 'BUYER_NOT_FOUND' } });
      expect(await told()).toEqual([]);
      const stored = await h.db.familyList.findUniqueOrThrow({ where: { id: listId } });
      expect([stored.publishedAt, stored.assigneeId]).toEqual([null, null]);
    });

    it('after the action takes the own notifications along, and no others', async () => {
      const family = await makeFamily('anna', 'boris', 'carl');
      const listId = await draft();
      const leave = await agreed(departure('boris'));
      const answers = await h.inOrder('families', family, () => anna.publish(listId), leave);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect(await told()).toEqual(['carl list_published']);
    });
  });

  it('gives a person who joins again none of the old ones', async () => {
    await makeFamily('anna', 'boris');
    const [first, second] = [await draft(), await draft()];
    await ok(anna.publish(first, 'boris'));
    await ok(anna.publish(second, 'boris'));
    await ok(anna.complete(first));
    const ids = (await shownTo(boris)).map(({ id }) => id);
    expect(ids).toHaveLength(3);
    const former = familyApi('boris', (await boris.family()).body.family.membership);
    await gone(DEPARTURES.leaves('boris'));
    for (const who of [boris, former]) {
      expect((await who.notifications()).body.code).toBe('FAMILY_NOT_FOUND');
      expect((await who.markRead(ids)).body.code).toBe('FAMILY_NOT_FOUND');
    }

    await join(boris);
    // A repeated press of an action that is done tells nobody anew.
    await ok(anna.publish(first));
    await ok(anna.complete(first));
    expect((await boris.notifications()).body).toEqual({ notifications: [], unread: 0 });
    // The buyer of before is not the buyer of now.
    expect((await boris.list(second)).body.list.assignee).toBeNull();
    await ok(anna.complete(second));
    expect(await told()).toEqual([]);

    // What is new belongs to the new membership; the former one neither reads nor marks it.
    await ok(anna.publish(await draft()));
    const [notice] = await shownTo(boris);
    expect((await former.notifications()).status).toBe(404);
    expect((await former.markRead([notice.id])).status).toBe(404);
    expect(await shownTo(boris)).toEqual([notice]);
    // An author who came back is a present member and the author.
    const ofBoris = await makeList('boris', 'Бориса', ['apple']);
    await gone(DEPARTURES.leaves('boris'));
    await join(boris);
    await ok(anna.complete(ofBoris));
    expect((await shownTo(boris)).map(({ event }) => event)).toEqual(['list_completed']);
  });

  describe('reading', () => {
    it('shows each person the own ones only', async () => {
      await makeFamily('anna', 'boris', 'carl');
      await makeFamily('admin');
      await ok(anna.publish(await draft(), 'boris'));
      const before = await h.stateOf();
      expect((await boris.notifications()).body.unread).toBe(1);
      for (const who of [anna, carl, admin]) {
        expect((await who.notifications()).body).toEqual({ notifications: [], unread: 0 });
      }
      expect((await familyApi('dora').notifications()).body.code).toBe('FAMILY_NOT_FOUND');
      // Reading alone marks nothing.
      expect(await h.stateOf()).toEqual(before);
    });

    it('shows nothing of a list the person may not see, whatever the rows say', async () => {
      await makeFamily('anna', 'boris');
      await makeFamily('carl');
      const [own, other] = [await draft(), await makeList('carl', 'Чужой', ['apple'])];
      const ofBoris = await makeList('boris', 'Бориса', ['apple']);
      await h.db.familyNotification.deleteMany({
        where: { listId: { in: [own, other, ofBoris] } },
      });
      await h.db.familyNotification.createMany({
        data: [
          { recipientId: 'boris', listId: own, event: 'list_published' }, // a draft of anna
          { recipientId: 'boris', listId: other, event: 'list_published' }, // of another family
          { recipientId: 'boris', listId: ofBoris, event: 'constructor' }, // of a later version
        ],
      });
      expect((await boris.notifications()).body).toEqual({ notifications: [], unread: 0 });
    });

    it('is not broken by the data of a row it cannot read', async () => {
      await makeFamily('anna', 'boris');
      const values = [
        [1, 2],
        { bought: '6', total: 7, buyers: 'x' },
        { bought: 1, total: 7, buyers: [5, { userId: 'anna' }, { userId: 'anna', count: 1 }] },
      ];
      for (const data of values) {
        const listId = await makeList('anna', 'Список', ['apple']);
        await h.db.familyNotification.deleteMany({ where: { listId } });
        await h.db.familyNotification.create({
          data: { recipientId: 'boris', listId, event: 'list_completed', data },
        });
      }
      const shown = await shownTo(boris);
      expect(
        shown.map(({ bought, buyers }) => [bought, buyers.map(({ id, count }) => [id, count])])
      ).toEqual(
        expect.arrayContaining([
          [null, []],
          [null, []],
          [{ count: 1, total: 7 }, [['anna', 1]]],
        ])
      );
      expect(shown).toHaveLength(3);
    });

    it('names a person who left, without the picture, and no deleted account', async () => {
      await makeFamily('anna', 'boris', 'carl');
      const listId = await draft();
      await ok(anna.publish(listId));
      const { items } = (await anna.list(listId)).body.list;
      await ok(boris.update(listId, items[0].id, { isPurchased: true }));
      await ok(boris.complete(listId));
      await gone(DEPARTURES.leaves('boris'));
      const [left] = await shownTo(anna);
      expect(left.actor).toEqual({ id: 'boris', name: 'Boris', image: null });
      expect(left.buyers).toEqual([{ ...left.actor, me: false, count: 1 }]);
      await h.db.user.delete({ where: { id: 'boris' } });
      const { body } = await anna.notifications();
      expect(body.notifications[0].actor).toEqual({ id: null, name: null, image: null });
      expect(body.notifications[0].buyers).toEqual([
        { id: null, name: null, image: null, me: false, count: 1 },
      ]);
      expect(JSON.stringify(body)).not.toMatch(/boris/i);
    });

    /** One published list with its notification for Boris: its age and that of the reading, in hours. */
    async function noticeOf(
      familyId: string,
      name: string,
      age: number,
      readAge: number | null
    ): Promise<void> {
      const hour = 3_600_000;
      const now = Date.now();
      const { id: listId } = await h.db.familyList.create({
        data: { familyId, name, authorId: 'anna', publishedAt: new Date(now) },
      });
      await h.db.familyNotification.create({
        data: {
          recipientId: 'boris',
          listId,
          event: 'list_published',
          createdAt: new Date(now - age * hour),
          readAt: readAge === null ? null : new Date(now - readAge * hour),
        },
      });
    }

    it('answers with the unread first and then the newest, when both are mixed', async () => {
      const familyId = await makeFamily('anna', 'boris');
      await noticeOf(familyId, 'read, 1 h', 1, 0.5);
      await noticeOf(familyId, 'unread, 4 h', 4, null);
      await noticeOf(familyId, 'read, 3 h', 3, 2);
      await noticeOf(familyId, 'unread, 2 h', 2, null);
      const { body } = await boris.notifications();
      expect(
        body.notifications.map(({ list, unread }: FamilyNotice) => [list.name, unread])
      ).toEqual([
        ['unread, 2 h', true],
        ['unread, 4 h', true],
        ['read, 1 h', false],
        ['read, 3 h', false],
      ]);
    });

    it('has the unread first in the limit, counts all, and keeps the read for a day', async () => {
      const familyId = await makeFamily('anna', 'boris');
      const add = (name: string, age: number, readAge: number | null) =>
        noticeOf(familyId, name, age, readAge);
      await add('read long ago', 30, 25);
      await add('read today', 30, 23);
      await add('new', 1, null);
      const names = async () => (await shownTo(boris)).map(({ list }) => list.name);
      expect(await names()).toEqual(['new', 'read today']);

      for (let index = 0; index < 21; index += 1) await add(`old ${index}`, 100 + index, null);
      const { body } = await boris.notifications();
      expect(body.unread).toBe(22);
      expect(await names()).toEqual(['new', ...Array.from({ length: 19 }, (_, i) => `old ${i}`)]);
      // What is seen is marked, and then the rest comes up: the number can reach zero.
      await ok(boris.markRead(body.notifications.map(({ id }: FamilyNotice) => id)));
      const rest = (await boris.notifications()).body;
      expect(rest.unread).toBe(2);
      expect(rest.notifications.filter(({ unread }: FamilyNotice) => unread)).toHaveLength(2);
    });

    it('is refused when the person leaves while it waits', async () => {
      await makeFamily('anna', 'boris');
      await ok(anna.publish(await draft()));
      const stayed = await h.whileWaiting(
        'family_notifications',
        async () => {},
        () => boris.notifications()
      );
      expect([stayed.status, stayed.body.unread]).toEqual([200, 1]);
      const left = await h.whileWaiting(
        'family_notifications',
        (tx) => tx.familyMember.delete({ where: { userId: 'boris' } }),
        () => boris.notifications()
      );
      expect([left.status, left.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
    });
  });

  describe('marking', () => {
    it('concerns the named ones of the caller, and the first time stays', async () => {
      await makeFamily('anna', 'boris', 'carl');
      await makeFamily('admin');
      for (let index = 0; index < 2; index += 1) await ok(anna.publish(await draft()));
      const [second, first] = await shownTo(boris);
      const foreign = (await shownTo(carl)).map(({ id }) => id);
      const before = await h.stateOf();
      // Of another member, of another family, of nobody: the same answer and no change.
      for (const [who, ids] of [
        [boris, foreign],
        [anna, foreign],
        [admin, foreign],
        [boris, ['nothing']],
      ] as const) {
        expect(await who.markRead(ids)).toEqual({ status: 200, body: { success: true } });
      }
      expect((await familyApi('dora').markRead(foreign)).status).toBe(404);
      expect(await h.stateOf()).toEqual(before);

      await ok(boris.markRead([first.id, ...foreign]));
      const { body } = await boris.notifications();
      expect(body.unread).toBe(1);
      expect(body.notifications).toEqual([second, { ...first, unread: false }]);
      expect((await carl.notifications()).body.unread).toBe(2);
      const marked = await h.stateOf();
      await ok(boris.markRead([first.id]));
      expect(await h.stateOf()).toEqual(marked);
      const { readAt } = await h.db.familyNotification.findUniqueOrThrow({
        where: { id: first.id },
      });
      expect(Math.abs(readAt!.getTime() - Date.now())).toBeLessThan(60_000);
    });

    it.each([undefined, null, 'x', [], [5], [null], ['a\u0000'], Array(21).fill('x')])(
      'refuses %j',
      async (ids) => {
        await makeFamily('anna', 'boris');
        expect((await boris.markRead(ids)).body.code).toBe('INVALID_REQUEST');
      }
    );

    it('is refused when the person leaves while it waits for the lock', async () => {
      const family = await makeFamily('anna', 'boris');
      await ok(anna.publish(await draft()));
      const [{ id }] = await shownTo(boris);
      const leave = await agreed(DEPARTURES['is removed']('boris'));
      const [, marked] = await h.inOrder('families', family, leave, () => boris.markRead([id]));
      expect([marked.status, marked.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
    });

    it('of a list that is deleted meanwhile is no failure', async () => {
      const family = await makeFamily('anna', 'boris');
      const listId = await draft();
      await ok(anna.publish(listId));
      const [{ id }] = await shownTo(boris);
      const answers = await h.inOrder(
        'families',
        family,
        () => anna.deleteList(listId),
        () => boris.markRead([id])
      );
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect((await boris.notifications()).body).toEqual({ notifications: [], unread: 0 });
    });
  });

  it('is closed while the switch is off, and as before when it is on again', async () => {
    await makeFamily('anna', 'boris');
    const listId = await draft();
    await ok(anna.publish(listId, 'boris'));
    const unpublished = await draft();
    const shown = await boris.notifications();
    const before = await h.stateOf();
    vi.stubEnv('FAMILY_LISTS_ENABLED', '0');
    for (const answer of [
      await boris.notifications(),
      await boris.markRead([shown.body.notifications[0].id]),
      await anna.publish(unpublished, 'boris'),
      await boris.complete(listId),
    ]) {
      expect([answer.status, answer.body.code]).toEqual([503, 'FAMILY_OFF']);
    }
    expect(await h.stateOf()).toEqual(before);
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    expect(await boris.notifications()).toEqual(shown);
  });
});
