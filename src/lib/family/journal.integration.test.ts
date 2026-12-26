// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  photoFor,
  request,
  url,
} from '@/test/family-harness';
import type { FamilyJournalEntry } from './journal';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

const NOT_FOUND = {
  status: 404,
  headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
  text: '',
};

// AC-7 on real PostgreSQL, through the real routes: the events are written by the actions.
describe.skipIf(!url)('the journal and the photos of a family', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const carl = familyApi('carl');
  const dora = familyApi('dora');
  const admin = familyApi('admin');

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

  type Answer = { status: number; body: Record<string, unknown> };
  /** Answers the question of a departure, as a screen does. */
  const agree = async (run: (consent?: unknown) => Promise<Answer>) => {
    const question = await run();
    expect(question.body.code).toBe('CONSENT_REQUIRED');
    expect((await run(question.body.consent)).status).toBe(200);
  };
  const entriesOf = async (api: ReturnType<typeof familyApi>): Promise<FamilyJournalEntry[]> => {
    const { status, body } = await api.journal();
    expect(status).toBe(200);
    return body.entries;
  };
  /** For example `Boris item_bought Supper Apple` or `Anna member_removed → Boris`. */
  const told = ({ actor, type, subject, listName, product, bought }: FamilyJournalEntry) =>
    [
      actor && (actor.name ?? 'gone'),
      type,
      listName,
      product?.nameEn,
      bought && `${bought.count}/${bought.total}`,
      subject && `→ ${subject.name ?? 'gone'}`,
    ]
      .filter(Boolean)
      .join(' ');

  async function supper() {
    const listId = await makeList('anna', 'На ужин', ['apple', 'pear']);
    const { items } = (await anna.list(listId)).body.list;
    await boris.update(listId, items[0].id, { isPurchased: true });
    await boris.update(listId, items[1].id, { isPurchased: true });
    await anna.update(listId, items[1].id, { isPurchased: false });
    await boris.add(listId, { productId: 'plum' });
    const plum = (await anna.list(listId)).body.list.items[2];
    await anna.removeItem(listId, plum.id);
    await boris.complete(listId);
    return listId;
  }

  /** anna organizes, boris is a member, dora was one and left, carl joined after everything. */
  async function story() {
    const images = { anna: await h.givePhoto('anna'), boris: await h.givePhoto('boris') };
    await h.givePhoto('dora');
    const familyId = await makeFamily('anna', 'boris', 'dora');
    const { membership } = (await dora.family()).body.family;
    const listId = await supper();
    await agree((consent) => dora.leave(consent));
    expect((await carl.join((await anna.invite()).body.token)).status).toBe(200);
    return { images, familyId, listId, former: membership as string };
  }

  const STORY = [
    'Carl member_joined',
    'member_left → Dora',
    'Boris list_completed На ужин 1/2',
    'Anna item_removed На ужин Plum',
    'Boris item_added На ужин Plum',
    'Anna item_unmarked На ужин Pear',
    'Boris item_bought На ужин Pear',
    'Boris item_bought На ужин Apple',
    'Anna list_published На ужин',
    'Dora member_joined',
    'Boris member_joined',
    'Anna family_created',
  ];
  const addGuest = () =>
    h.db.user.create({
      data: {
        id: 'guest',
        email: 'guest@example.test',
        isGuest: true,
        guestLastActiveAt: new Date(),
      },
    });

  describe('who reads the journal', () => {
    it('is every present member, also one who joined later, and the read changes no row', async () => {
      const { images } = await story();
      const before = await h.stateOf();
      for (const [me, api] of [
        ['anna', anna],
        ['boris', boris],
        ['carl', carl],
      ] as const) {
        const entries = await entriesOf(api);
        expect(entries.map(told), me).toEqual(STORY);
        for (const person of entries.flatMap(({ actor, subject }) => [actor, subject])) {
          if (person) expect(person.me).toBe(person.id === me);
        }
        expect(entries[2].actor).toMatchObject({ id: 'boris', image: images.boris });
        expect(entries[3].actor).toMatchObject({ id: 'anna', image: images.anna });
        expect(entries[0].actor?.image).toBe('/avatars/carl.webp');
        // A former member keeps the name and loses the picture.
        expect(entries[1].subject).toEqual({ id: 'dora', name: 'Dora', image: null, me: false });
        expect(entries[9].actor).toEqual({ id: 'dora', name: 'Dora', image: null, me: false });
      }
      expect(await h.stateOf()).toEqual(before);
    });

    it('is nobody else', async () => {
      const { former } = await story();
      await makeFamily('admin');
      await addGuest();
      const before = await h.stateOf();
      const { GET } = await import('@/app/api/family/journal/route');

      // A member of another family reads that one, and nothing of this.
      expect((await entriesOf(admin)).map(told)).toEqual(['Admin family_created']);
      // A former member without and with the membership of the open page, and a stranger with it.
      for (const api of [dora, familyApi('dora', former), familyApi('admin', former)]) {
        const { status, body } = await api.journal();
        expect([status, Object.keys(body), body.code]).toEqual([
          404,
          ['error', 'code'],
          'FAMILY_NOT_FOUND',
        ]);
      }
      const guest = await as('guest', () => GET(request('GET')), true);
      expect([guest.status, (await guest.json()).code]).toEqual([403, 'GUEST_ACCOUNT']);
      expect((await GET(request('GET'))).status).toBe(401);
      vi.stubEnv('FAMILY_LISTS_ENABLED', '0');
      expect((await anna.journal()).body.code).toBe('FAMILY_OFF');
      expect(await h.stateOf()).toEqual(before);
    });

    it('is not a person who leaves while the read waits', async () => {
      await story();
      const waited = await h.whileWaiting(
        'family_events',
        (tx) => tx.familyMember.delete({ where: { userId: 'boris' } }),
        () => boris.journal()
      );
      expect([waited.status, waited.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
      // The wait alone refuses nobody.
      const stayed = await h.whileWaiting(
        'family_events',
        async () => {},
        () => anna.journal()
      );
      expect(stayed.status).toBe(200);
    });
  });

  describe('what it tells', () => {
    it('has only the named fields: no stored row, no email', async () => {
      const { listId, familyId } = await story();
      const { body } = await anna.journal();
      expect(Object.keys(body)).toEqual(['entries', 'older']);
      for (const entry of body.entries) {
        expect(Object.keys(entry).sort()).toEqual(
          ['actor', 'at', 'bought', 'id', 'listName', 'product', 'subject', 'type'].sort()
        );
      }
      const text = JSON.stringify(body);
      for (const hidden of ['@', 'buyers', 'userId', 'familyId', familyId, listId]) {
        expect(text).not.toContain(hidden);
      }
    });

    it('keeps the names of the moment when the list and the product are gone', async () => {
      const { listId } = await story();
      await h.db.product.update({ where: { id: 'pear' }, data: { nameEn: 'Renamed' } });
      await h.db.product.delete({ where: { id: 'apple' } });
      await anna.deleteList(listId);
      expect((await entriesOf(boris)).map(told)).toEqual(['Anna list_deleted На ужин', ...STORY]);
    });

    it('names both people of a removal', async () => {
      await makeFamily('anna', 'boris');
      await agree((consent) => anna.remove('boris', consent));
      const [removal] = await entriesOf(anna);
      expect(told(removal)).toBe('Anna member_removed → Boris');
      expect(removal.actor?.me).toBe(true);
    });

    it('says the same about a deleted account, whoever deleted it, and names nobody', async () => {
      const seen = [];
      for (const [who, remove] of [
        ['the person', (consent?: unknown) => boris.deleteAccount(consent)],
        ['an administrator', (consent?: unknown) => admin.deleteUser('boris', consent)],
      ] as const) {
        await h.seedPeople();
        await h.givePhoto('admin');
        await makeFamily('anna', 'boris');
        await supper();
        await agree(remove);
        const stored = await h.db.familyEvent.findFirstOrThrow({
          where: { type: 'member_account_deleted' },
        });
        // The row does hold the administrator; that is what must not come out.
        expect([who, stored.actorId]).toEqual([who, who === 'the person' ? null : 'admin']);
        const { body } = await anna.journal();
        expect(JSON.stringify(body)).not.toMatch(/admin/i);
        const [entry] = body.entries;
        expect(entry).toMatchObject({ type: 'member_account_deleted', actor: null, subject: null });
        // The other rows of that person have no name and no picture any more.
        expect(body.entries.map(told)).toContain('gone item_bought На ужин Apple');
        expect(JSON.stringify(body)).not.toMatch(/boris/i);
        seen.push({ ...entry, id: '', at: 0 });
      }
      expect(seen[0]).toEqual(seen[1]);
    });

    it('is not broken by an event it does not know, and says nothing of what is in it', async () => {
      const familyId = await makeFamily('anna');
      const event = (data: { type: string; actorId?: string; listName?: string; data?: object }) =>
        h.db.familyEvent.create({ data: { familyId, actorId: 'admin', ...data } });
      await event({ type: 'product_deleted', listName: 'Тайна', data: { secret: 1 } });
      await event({ type: 'constructor' });
      await event({ type: 'item_bought', listName: 'Тайна' });
      await event({ type: 'list_completed', actorId: 'anna', data: [1, 2] });
      await event({ type: 'list_completed', actorId: 'anna', data: { bought: '6', total: 7 } });
      const { status, body } = await anna.journal();
      expect(status).toBe(200);
      expect(JSON.stringify(body)).not.toMatch(/Тайна|secret|admin/i);
      expect(body.entries.map(({ type }: FamilyJournalEntry) => type).sort()).toEqual([
        'family_created',
        'list_completed',
        'list_completed',
        'unknown',
        'unknown',
        'unknown',
      ]);
      expect(body.entries.every(({ bought }: FamilyJournalEntry) => bought === null)).toBe(true);
    });
  });

  describe('the pages', () => {
    /** Reads to the end; `between` runs after each page. */
    async function readAll(between: () => Promise<unknown> = async () => {}) {
      const pages: FamilyJournalEntry[][] = [];
      let place: string | undefined;
      do {
        const { status, body } = await anna.journal(place);
        expect(status).toBe(200);
        pages.push(body.entries);
        place = body.older ?? undefined;
        await between();
      } while (place);
      return pages;
    }

    it('give every event once while new ones arrive, also in one millisecond', async () => {
      const familyId = await makeFamily('anna', 'boris');
      const listId = await makeList('anna', 'Большой', ['apple']);
      const start = Date.now() - 60_000;
      // Seven events in each millisecond, so the end of a page falls into one of them.
      await h.db.familyEvent.createMany({
        data: Array.from({ length: 95 }, (_, index) => ({
          id: randomUUID(),
          familyId,
          actorId: 'boris',
          type: 'list_published',
          listName: `${index}`,
          createdAt: new Date(start + Math.floor(index / 7)),
        })),
      });
      const before = (await h.eventsOf(familyId)).map(({ id }) => id);
      const pages = await readAll(() =>
        boris.add(listId, { productId: 'pear' }, { productId: 'plum' }, { productId: 'melon' })
      );
      expect(pages.map(({ length }) => length)).toEqual([30, 30, 30, before.length - 90]);
      const seen = pages.flat().map(({ id }) => id);
      expect(new Set(seen).size).toBe(seen.length);
      expect([...seen].sort()).toEqual([...before].sort());
      const times = pages.flat().map(({ at }) => at);
      expect(times).toEqual([...times].sort((a, b) => b - a));
      // The new ones are at the beginning, in the order in which they were added.
      expect((await entriesOf(anna)).slice(0, 3).map(told)).toEqual(
        ['Melon', 'Plum', 'Pear'].map((name) => `Boris item_added Большой ${name}`)
      );
    });

    it('end exactly with the last event', async () => {
      const familyId = await makeFamily('anna');
      const add = (count: number) =>
        h.db.familyEvent.createMany({
          data: Array.from({ length: count }, () => ({ familyId, type: 'list_published' })),
        });
      await add(29);
      expect((await readAll()).map(({ length }) => length)).toEqual([30]);
      await add(1);
      expect((await readAll()).map(({ length }) => length)).toEqual([30, 1]);
    });

    it.each(['', 'x', '1', '1_', '_a', '-1_a', '1e3_a', "1_a'", '99999999999999_a', '1_a b'])(
      'refuse the place %j',
      async (place) => {
        await makeFamily('anna');
        const { status, body } = await anna.journal(place);
        expect([status, body.code]).toEqual([400, 'INVALID_REQUEST']);
      }
    );

    it('open nothing of another family by a place in it', async () => {
      await makeFamily('anna', 'boris');
      await supper();
      const [newest] = await entriesOf(anna);
      await makeFamily('carl');
      const { body } = await carl.journal(`${newest.at + 60_000}_${newest.id}`);
      expect(body.entries.map(told)).toEqual(['Carl family_created']);
    });
  });

  describe('an own photo', () => {
    it('is served to every present member and to nobody else', async () => {
      const { images } = await story();
      await makeFamily('admin');
      await addGuest();
      const before = await h.stateOf();
      for (const reader of ['anna', 'boris', 'carl']) {
        const { status, headers, text } = await photoFor(reader, images.boris);
        expect([reader, status, text]).toEqual([reader, 200, 'bytes of boris-photo']);
        expect(headers).toEqual({ ...NOT_FOUND.headers, 'content-type': 'image/webp' });
      }
      const unknown = `/api/account/photo/${'u'.repeat(43)}`;
      for (const [reader, path, options] of [
        ['dora', images.boris, {}],
        ['admin', images.boris, {}],
        ['guest', images.boris, { isGuest: true }],
        [null, images.boris, {}],
        ['anna', unknown, {}],
        // A browser that kept the picture asks whether it has changed: no 304.
        ['dora', images.boris, { headers: { 'if-none-match': '*' } }],
      ] as const) {
        expect(await photoFor(reader, path, options), `${reader} ${path}`).toEqual(NOT_FOUND);
      }
      // Nor does the family see the photo of a person who left.
      const { image } = await h.db.user.findUniqueOrThrow({ where: { id: 'dora' } });
      expect(await photoFor('anna', image!)).toEqual(NOT_FOUND);
      expect((await photoFor('dora', image!)).status).toBe(200);
      expect(await h.stateOf()).toEqual(before);
      // No guest gets into a family; a row that says so opens nothing.
      await h.db.user.update({
        where: { id: 'carl' },
        data: { isGuest: true, guestLastActiveAt: new Date() },
      });
      expect(await photoFor('carl', images.boris, { isGuest: true })).toEqual(NOT_FOUND);
    });

    it('is closed at its old address, for the owner as for the family', async () => {
      const { images } = await story();
      const present = await h.givePhoto('boris', 'second');
      for (const reader of ['anna', 'boris', 'carl', 'dora', 'admin', null]) {
        expect(await photoFor(reader, images.boris), `${reader}`).toEqual(NOT_FOUND);
      }
      expect((await photoFor('anna', present)).text).toBe('bytes of boris-second');
      // A row that is not the picture of its owner any more is no photo either.
      await h.db.user.update({ where: { id: 'boris' }, data: { image: '/avatars/egg.webp' } });
      for (const reader of ['anna', 'boris']) {
        expect(await photoFor(reader, present), reader).toEqual(NOT_FOUND);
      }
    });

    it.each([undefined, '0', 'true'])('is for its owner alone, the switch %j', async (value) => {
      const { images } = await story();
      vi.stubEnv('FAMILY_LISTS_ENABLED', value);
      expect((await photoFor('boris', images.boris)).status).toBe(200);
      for (const reader of ['anna', 'carl', 'dora', 'admin', null]) {
        expect(await photoFor(reader, images.boris), `${reader}`).toEqual(NOT_FOUND);
      }
    });

    it('is not given when the reader or the owner leaves while the read waits', async () => {
      const { images } = await story();
      for (const leaver of ['carl', 'boris']) {
        const waited = await h.whileWaiting(
          'user_avatar_photos',
          (tx) => tx.familyMember.delete({ where: { userId: leaver } }),
          () => photoFor('carl', images.boris)
        );
        expect(waited, leaver).toEqual(NOT_FOUND);
        if (leaver === 'carl') await carl.join((await anna.invite()).body.token);
      }
      const stayed = await h.whileWaiting(
        'user_avatar_photos',
        async () => {},
        () => photoFor('carl', images.anna)
      );
      expect(stayed.status).toBe(200);
    });

    it('leaves the family with the person: removed, or the account deleted', async () => {
      const { images } = await story();
      await agree((consent) => anna.remove('carl', consent));
      expect(await photoFor('carl', images.boris)).toEqual(NOT_FOUND);
      expect((await carl.journal()).status).toBe(404);

      await agree((consent) => boris.deleteAccount(consent));
      expect(await h.db.userAvatarPhoto.count({ where: { userId: 'boris' } })).toBe(0);
      expect(await photoFor('anna', images.boris)).toEqual(NOT_FOUND);
      expect((await boris.journal()).status).toBe(401);
      const answers = [await anna.journal(), await anna.family(), await anna.lists()];
      expect(JSON.stringify(answers)).not.toMatch(/boris/i);
    });
  });
});
