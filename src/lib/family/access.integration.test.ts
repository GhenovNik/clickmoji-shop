// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
  type State,
} from '@/test/family-harness';
import { photoPath } from '@/lib/avatars';
import { newImportRequestId } from '@/lib/import-request';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);
// The only provider a member can reach from these routes; it answers nothing and costs nothing.
vi.mock('@/lib/services/ai-products', () => ({
  analyzeSmartProduct: async () => {
    throw new Error('no provider in this test');
  },
}));

const API = join(process.cwd(), 'src/app/api');
/** `lists/[listId]/route.ts GET` for every method of every route file. */
const routes = readdirSync(API, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('route.ts'))
  .flatMap((file) =>
    [
      ...readFileSync(join(API, file), 'utf8').matchAll(
        /export (?:async function|const) (GET|POST|PUT|PATCH|DELETE)\b/g
      ),
    ].map(([, method]) => `${file} ${method}`)
  );

// AC-2, INV-1 and AC-12 on real PostgreSQL, through the real routes.
describe.skipIf(!url)('what one person of a family sees of the other', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
    for (const name of ['GOOGLE_GENAI_API_KEY', 'GEMINI_API_KEY']) vi.stubEnv(name, '');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });

  const photoToken = (id: string) => `${id}-photo`.padEnd(43, 'x');

  // Everything personal of this person carries `<id>-` in its id and the word
  // for a secret with the same id in its text.
  async function personalData(id: string) {
    const secret = `СЕКРЕТ-${id}`;
    const token = photoToken(id);
    await h.db.userAvatarPhoto.create({
      data: { userId: id, token, bytes: Buffer.from(`picture of ${id}`) },
    });
    await h.db.user.update({ where: { id }, data: { image: photoPath(token) } });
    await h.db.product.create({
      data: {
        id: `${id}-product`,
        name: `${secret} товар`,
        nameEn: `SECRET-${id} product`,
        emoji: '',
        categoryId: 'fruit',
        isGlobal: false,
        createdById: id,
        variants: {
          create: {
            id: `${id}-variant`,
            name: `${secret} вид`,
            nameEn: `SECRET-${id} variant`,
            emoji: '',
          },
        },
      },
    });
    const item = {
      id: `${id}-item`,
      productId: `${id}-product`,
      variantId: `${id}-variant`,
      note: `${secret} заметка`,
    };
    await h.db.list.create({
      data: {
        id: `${id}-list`,
        name: `${secret} список`,
        userId: id,
        isActive: true,
        items: { create: item },
      },
    });
    await h.db.favorite.create({
      data: { id: `${id}-favorite`, userId: id, productId: `${id}-product`, usageCount: 5 },
    });
    await h.db.variantFavorite.create({
      data: { id: `${id}-star`, userId: id, variantId: `${id}-variant` },
    });
    await h.db.listHistory.create({
      data: {
        id: `${id}-history`,
        userId: id,
        listId: `${id}-list`,
        listName: `${secret} история`,
        items: {
          create: {
            productId: `${id}-product`,
            variantId: `${id}-variant`,
            productName: `${secret} куплено`,
            productEmoji: '',
            categoryName: 'Фрукты',
            addedAt: new Date(),
          },
        },
      },
    });
  }

  let drafts: Record<string, { list: string; item: string }>;
  let shared: string;
  beforeEach(async () => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    await h.seedPeople();
    // anna is the organizer, boris a member.
    await makeFamily('anna', 'boris');
    drafts = {};
    for (const id of ['anna', 'boris']) {
      await personalData(id);
      const list = await makeList(id, `СЕКРЕТ-${id} черновик`, ['apple'], { publish: false });
      const { items } = (await familyApi(id).list(list)).body.list;
      drafts[id] = { list, item: items[0].id };
    }
    shared = await makeList('anna', 'Общий', ['pear']);
    // One notification for each; the text of its data stands for what only the reader may know.
    await h.db.familyNotification.deleteMany({ where: { listId: shared } });
    await h.db.familyNotification.createMany({
      data: ['anna', 'boris'].map((id) => ({
        id: `${id}-notification`,
        recipientId: id,
        listId: shared,
        event: 'list_completed',
        data: { bought: 1, total: 1, buyers: [{ userId: `СЕКРЕТ-${id}`, count: 1 }] },
      })),
    });
    // Old rows of the caller may point at a private product of somebody else.
    for (const [id, other] of [
      ['anna', 'boris'],
      ['boris', 'anna'],
    ]) {
      await h.db.item.create({
        data: { id: `legacy-${id}`, listId: `${id}-list`, productId: `${other}-product` },
      });
      await h.db.favorite.create({ data: { userId: id, productId: `${other}-product` } });
      await h.db.variantFavorite.create({ data: { userId: id, variantId: `${other}-variant` } });
    }
  });

  type Call = {
    route: string;
    /** The status every refusal has; an own collection answers 200 without the other's rows. */
    status: number;
    run: (me: string, other: string) => Promise<Response>;
  };
  const load = (file: string): Promise<Record<string, (...args: unknown[]) => Promise<Response>>> =>
    import(/* @vite-ignore */ join(API, file));
  const call = (
    route: string,
    status: number,
    build: (
      me: string,
      other: string
    ) => { params?: Record<string, string>; body?: unknown; query?: string } = () => ({})
  ): Call => ({
    route,
    status,
    run: async (me, other) => {
      const [file, method] = route.split(' ');
      const { params = {}, body, query = '' } = build(me, other);
      const handler = (await load(file))[method];
      return as(me, () =>
        handler(request(method, body, { path: `/api/x?${query}` }), {
          params: Promise.resolve(params),
        })
      );
    },
  });
  const list = (_me: string, other: string) => ({ params: { listId: `${other}-list` } });
  const draft = (_me: string, other: string) => ({ params: { listId: drafts[other].list } });
  const draftItem = (_me: string, other: string) => ({
    params: { listId: drafts[other].list, itemId: drafts[other].item },
  });
  const secretName = (other: string) => encodeURIComponent(`СЕКРЕТ-${other}`);

  const press = { productName: 'Яблоко' };
  const calls: Call[] = [
    call('lists/route.ts GET', 200),
    call('lists/route.ts POST', 200, () => ({ body: { name: 'Мой' } })),
    call('lists/init/route.ts POST', 200),
    call('lists/[listId]/route.ts GET', 200, (me) => ({ params: { listId: `${me}-list` } })),
    call('lists/[listId]/route.ts GET', 404, list),
    call('lists/[listId]/route.ts PUT', 404, (me, other) => ({
      ...list(me, other),
      body: { name: 'Чужой', isActive: true },
    })),
    call('lists/[listId]/route.ts DELETE', 404, list),
    call('lists/[listId]/items/route.ts POST', 404, (me, other) => ({
      ...list(me, other),
      body: { items: [{ productId: 'apple' }] },
    })),
    call('lists/[listId]/items/route.ts POST', 404, (me, other) => ({
      params: { listId: `${me}-list` },
      body: { items: [{ productId: `${other}-product` }] },
    })),
    call('lists/[listId]/items/route.ts POST', 400, (me, other) => ({
      params: { listId: `${me}-list` },
      body: { items: [{ productId: 'apple', variantId: `${other}-variant` }] },
    })),
    call('lists/[listId]/items/[itemId]/route.ts PUT', 404, (_me, other) => ({
      params: { listId: `${other}-list`, itemId: `${other}-item` },
      body: { isPurchased: true, note: 'x' },
    })),
    call('lists/[listId]/items/[itemId]/route.ts PUT', 404, (me, other) => ({
      params: { listId: `${me}-list`, itemId: `${other}-item` },
      body: { note: 'x' },
    })),
    call('lists/[listId]/items/[itemId]/route.ts PUT', 404, (me) => ({
      params: { listId: `${me}-list`, itemId: `legacy-${me}` },
      body: { note: 'x' },
    })),
    call('lists/[listId]/items/[itemId]/route.ts DELETE', 404, (_me, other) => ({
      params: { listId: `${other}-list`, itemId: `${other}-item` },
    })),
    // A removal of an item that is not in the own list is answered like a repeated one.
    call('lists/[listId]/items/[itemId]/route.ts DELETE', 200, (me, other) => ({
      params: { listId: `${me}-list`, itemId: `${other}-item` },
    })),
    call('lists/import-text/route.ts POST', 404, (_me, other) => ({
      body: { listId: `${other}-list`, requestId: newImportRequestId(), text: 'Яблоко' },
    })),
    call('lists/import-text/route.ts POST', 200, (me, other) => ({
      body: {
        listId: `${me}-list`,
        requestId: newImportRequestId(),
        text: `SECRET-${other} product`,
      },
    })),
    call('history/route.ts GET', 200),
    call('history/route.ts POST', 404, (_me, other) => ({ body: { listId: `${other}-list` } })),
    call('history/[historyId]/route.ts DELETE', 404, (_me, other) => ({
      params: { historyId: `${other}-history` },
    })),
    call('history/[historyId]/restore/route.ts POST', 404, (_me, other) => ({
      params: { historyId: `${other}-history` },
    })),
    call('favorites/route.ts GET', 200),
    call('favorites/route.ts POST', 404, (_me, other) => ({
      body: { productId: `${other}-product` },
    })),
    call('favorites/route.ts POST', 404, (_me, other) => ({
      body: { variantId: `${other}-variant` },
    })),
    call('products/route.ts GET', 200),
    call('products/route.ts GET', 200, () => ({ query: 'categoryId=fruit' })),
    // Finds the similar product of the caller, never the one that was named.
    call('products/smart-create/route.ts POST', 409, (_me, other) => ({
      body: { productName: `СЕКРЕТ-${other} товар` },
    })),
    call('search/route.ts GET', 200, (_me, other) => ({ query: `q=${secretName(other)}` })),
    call('account/route.ts GET', 200),
    call('account/export/route.ts GET', 200),
    call('account/products/route.ts GET', 200),
    call('account/products/[productId]/route.ts PATCH', 404, (_me, other) => ({
      params: { productId: `${other}-product` },
      body: { updatedAt: new Date(0).toISOString(), name: 'Чужой' },
    })),
    call('account/products/[productId]/route.ts DELETE', 404, (_me, other) => ({
      params: { productId: `${other}-product` },
    })),
    // The photo of a person is not closed to the family: a present member sees it next to the actions.
    call('account/photo/[token]/route.ts GET', 200, (me) => ({
      params: { token: photoToken(me) },
    })),
    call('account/photo/[token]/route.ts GET', 200, (_me, other) => ({
      params: { token: photoToken(other) },
    })),
    call('family/route.ts GET', 200),
    call('family/lists/route.ts GET', 200),
    call('family/journal/route.ts GET', 200),
    call('family/notifications/route.ts GET', 200),
    // The answer is the same for an id of nobody; the row of the other person stays unread.
    call('family/notifications/read/route.ts POST', 200, (_me, other) => ({
      body: { ids: [`${other}-notification`] },
    })),
    call('family/search/route.ts GET', 200, (_me, other) => ({ query: `q=${secretName(other)}` })),
    call('family/lists/[listId]/import/route.ts POST', 200, (_me, other) => ({
      params: { listId: shared },
      body: {
        requestId: newImportRequestId(),
        text: `SECRET-${other} product\nЯблоко`,
        choices: [{ line: 0, pick: { productId: `${other}-product`, variantId: null } }],
      },
    })),
    // The private product of nobody enters a family list, the own one included.
    call('family/lists/[listId]/items/route.ts POST', 404, (_me, other) => ({
      params: { listId: shared },
      body: { items: [{ productId: `${other}-product` }] },
    })),
    call('family/lists/[listId]/items/route.ts POST', 400, (_me, other) => ({
      params: { listId: shared },
      body: { items: [{ productId: 'apple', variantId: `${other}-variant` }] },
    })),
    ...(
      [
        ['family/lists/[listId]/route.ts GET', draft],
        ['family/lists/[listId]/route.ts DELETE', draft],
        ['family/lists/[listId]/publish/route.ts POST', draft],
        [
          'family/lists/[listId]/publish/route.ts POST',
          (me: string, other: string) => ({ ...draft(me, other), body: { assigneeId: me } }),
        ],
        ['family/lists/[listId]/complete/route.ts POST', draft],
        ['family/lists/[listId]/again/route.ts POST', draft],
        ['family/lists/[listId]/items/[itemId]/route.ts DELETE', draftItem],
        [
          'family/lists/[listId]/products/route.ts POST',
          (me: string, other: string) => ({ ...draft(me, other), body: press }),
        ],
        [
          'family/lists/[listId]/products/route.ts POST',
          (me: string, other: string) => ({ ...list(me, other), body: press }),
        ],
        ...(['POST', 'PUT'] as const).map(
          (method) =>
            [
              `family/products/picture/route.ts ${method}`,
              (_me: string, other: string) => ({
                body: { scope: 'x', productId: `${other}-product` },
              }),
            ] as const
        ),
        [
          'family/products/[productId]/route.ts DELETE',
          (_me: string, other: string) => ({ params: { productId: `${other}-product` } }),
        ],
        ...[draft, list].map(
          (target) =>
            [
              'family/lists/[listId]/import/route.ts POST',
              (me: string, other: string) => ({
                ...target(me, other),
                body: { requestId: newImportRequestId(), text: 'Яблоко' },
              }),
            ] as const
        ),
        // A personal list is no family list either.
        ['family/lists/[listId]/route.ts GET', list],
        ['family/lists/[listId]/route.ts DELETE', list],
      ] as const
    ).map(([route, build]) => call(route, 404, build)),
    call('family/lists/[listId]/items/route.ts POST', 404, (me, other) => ({
      ...draft(me, other),
      body: { items: [{ productId: 'apple' }] },
    })),
    call('family/lists/[listId]/items/[itemId]/route.ts PUT', 404, (me, other) => ({
      ...draftItem(me, other),
      body: { isPurchased: true },
    })),
  ];

  // Every row that belongs to or mentions the other person's data.
  const rowsOf = (state: State, id: string) =>
    Object.fromEntries(
      Object.entries(state).map(([table, rows]) => [
        table,
        rows.filter((row) => {
          const text = JSON.stringify(row);
          return text.includes(`"${id}-`) || text.includes(`СЕКРЕТ-${id}`) || row.userId === id;
        }),
      ])
    );

  it.each([
    ['the member asks for the data of the organizer', 'boris', 'anna'],
    ['the organizer asks for the data of the member', 'anna', 'boris'],
  ])('%s: nothing appears and nothing changes', async (_name, me, other) => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { items: draftItems } = (await familyApi(other).list(drafts[other].list)).body.list;
    const secrets = new RegExp(
      `(СЕКРЕТ|SECRET)-${other}|"${other}-|${drafts[other].list}|${draftItems[0].id}|${other}@`
    );
    const before = rowsOf(await h.stateOf(), other);
    for (const { route, status, run } of calls) {
      const response = await run(me, other);
      const text = await response.text();
      expect([route, response.status]).toEqual([route, status]);
      // The own rows of the caller are there, so an empty answer is not what passes.
      if (/^(lists|history|favorites|account\/(export|products))\/route.ts GET$/.test(route)) {
        expect(text, route).toContain(`СЕКРЕТ-${me}`);
      }
      // The import repeats the line the caller typed; everything else shows nothing at all.
      const typed = /import(-text)?\/route/.test(route);
      expect(text, route).not.toMatch(typed ? new RegExp(`"${other}-|${other}@`) : secrets);
      // The path of a photo carries its token: only the family gets it, and no other answer.
      if (!route.startsWith('family/')) expect(text, route).not.toContain(photoToken(other));
      expect(rowsOf(await h.stateOf(), other), route).toEqual(before);
    }
    quiet.mockRestore();
  });

  it('lets nobody remove a star of another person', async () => {
    const { DELETE } = await import('@/app/api/favorites/route');
    const stars = () =>
      h.db.favorite.findMany({ where: { userId: 'boris' }, orderBy: { id: 'asc' } });
    const variantStars = () =>
      h.db.variantFavorite.findMany({ where: { userId: 'boris' }, orderBy: { id: 'asc' } });
    const before = [await stars(), await variantStars()];
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const query of ['productId=boris-product', 'variantId=boris-variant']) {
      const path = `/api/favorites?${query}`;
      await as('anna', () => DELETE(request('DELETE', undefined, { path })));
    }
    quiet.mockRestore();
    expect([await stars(), await variantStars()]).toEqual(before);
  });

  // Only the search of the family shows it (FR-11). Everything else a member calls answers as if it
  // did not exist, to the members too. shared-catalog-readiness.test.ts relies on these cases.
  describe('a product of the family', () => {
    const JAM = 'Наше варенье';
    const post = async (route: string, id: string, body: unknown) => {
      const response = await as(id, async () => (await load(route)).POST(request('POST', body)));
      return { status: response.status, text: await response.text() };
    };
    const search = (route: string, id: string, term: string) =>
      as(id, async () =>
        (await load(route)).GET(
          request('GET', undefined, { path: `/api/x?q=${encodeURIComponent(term)}` })
        )
      ).then((response) => response.text());

    beforeEach(async () => {
      const { familyId } = await h.db.familyMember.findUniqueOrThrow({ where: { userId: 'anna' } });
      await h.familyProduct(familyId);
      await h.db.list.create({ data: { id: 'carl-list', name: 'Мой', userId: 'carl' } });
    });

    // boris is a member, carl an outsider.
    it.each(['anna', 'boris', 'carl'])('is not found by a search of %s', async (id) => {
      expect(JSON.parse(await search('search/route.ts', id, JAM))).toEqual([]);
      expect(await search('search/route.ts', id, 'Яблоко')).toContain('"apple"');
    });

    it.each(['anna', 'boris'])('is found by the search of the family of %s', async (id) => {
      const { products } = JSON.parse(await search('family/search/route.ts', id, JAM));
      expect(products).toMatchObject([
        { id: 'fam-jam', name: JAM, match: 'exact', ofFamily: true },
      ]);
      expect(JSON.stringify(products)).not.toMatch(/familyId|createdById/);
      const apple = await search('family/search/route.ts', id, 'Яблоко');
      expect(apple).toContain('"apple"');
      expect(apple).not.toContain('ofFamily');
    });

    it('is not found by the search of another family', async () => {
      await makeFamily('carl');
      expect(JSON.parse(await search('family/search/route.ts', 'carl', JAM))).toEqual({
        products: [],
      });
    });

    it.each(['anna', 'boris', 'carl'])('is in no personal place of %s', async (id) => {
      const handler = async (route: string) => load(route);
      const add = await as(id, async () =>
        (await handler('lists/[listId]/items/route.ts')).POST(
          request('POST', { items: [{ productId: 'fam-jam' }] }),
          { params: Promise.resolve({ listId: `${id}-list` }) }
        )
      );
      expect(add.status).toBe(404);
      expect((await post('favorites/route.ts', id, { productId: 'fam-jam' })).status).toBe(404);
      for (const query of ['', 'categoryId=home']) {
        const response = await as(id, async () =>
          (await handler('products/route.ts')).GET(
            request('GET', undefined, { path: `/api/x?${query}` })
          )
        );
        const text = await response.text();
        expect(text).toContain('"soap"');
        expect(text).not.toContain('fam-jam');
      }
    });

    it('is not restored from a history into a personal list', async () => {
      await h.db.listHistoryItem.updateMany({
        where: { history: { userId: 'anna' } },
        data: { productId: 'fam-jam', variantId: null },
      });
      const response = await as('anna', async () =>
        (await load('history/[historyId]/restore/route.ts')).POST(request('POST'), {
          params: Promise.resolve({ historyId: 'anna-history' }),
        })
      );
      expect(await response.text()).not.toContain('fam-jam');
      expect(await h.db.item.count({ where: { productId: 'fam-jam' } })).toBe(0);
    });

    /** An import of the product by its name into the shared list, through both routes. */
    const importJam = (id: string) => familyApi(id).importText(shared, jamPress());
    const jamPress = () => ({ requestId: newImportRequestId(), text: JAM });

    it.each(['anna', 'boris'])('is imported by %s into the list of the family', async (id) => {
      const { status, body } = await importJam(id);
      expect([status, body.results.added]).toMatchObject([200, [{ id: 'fam-jam' }]]);
      expect(await h.db.familyItem.count({ where: { listId: shared, productId: 'fam-jam' } })).toBe(
        1
      );
    });

    it('is never imported by an outsider or a former member, by either route', async () => {
      const { body } = await familyApi('boris').leave();
      expect((await familyApi('boris').leave(body.consent)).status).toBe(200);
      const before = await h.stateOf();
      for (const id of ['boris', 'carl']) {
        const refused = await importJam(id);
        expect([refused.status, refused.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
      }
      // The personal route knows no family list, not even for a member.
      for (const id of ['anna', 'boris', 'carl']) {
        const { status } = await post('lists/import-text/route.ts', id, {
          ...jamPress(),
          listId: shared,
        });
        expect(status).toBe(404);
      }
      expect(await h.stateOf()).toEqual(before);
    });

    it.each(['anna', 'boris', 'carl'])('is not a card of the form of %s', async (id) => {
      const form = (nameRu: string, nameEn: string) =>
        post('products/smart-create/route.ts', id, {
          productName: nameRu,
          draft: { nameRu, nameEn, categoryId: 'home' },
        });
      const { status, text } = await form(JAM, 'Our jam');
      expect(status).toBe(409);
      expect(JSON.parse(text)).toMatchObject({ code: 'PRODUCT_CONFIRMATION_REQUIRED', cards: [] });
      expect(text).not.toContain('fam-jam');
      // The same request for a product the person may see is answered with its card.
      expect((await form('Яблоко', 'Apple')).text).toContain('"apple"');
    });

    it.each(['anna', 'boris', 'carl'])('is not taken by an import of %s', async (id) => {
      const list = `${id}-list`;
      const before = await h.db.item.findMany({ where: { listId: list } });
      for (const choices of [undefined, [{ line: 0, pick: { productId: 'fam-jam' } }]]) {
        const { status, text } = await post('lists/import-text/route.ts', id, {
          listId: list,
          requestId: newImportRequestId(),
          text: `${JAM}\nЯблоко`,
          choices,
        });
        expect(status).toBe(200);
        expect(text).not.toContain('fam-jam');
        const { results } = JSON.parse(text);
        expect(results.unresolved).toMatchObject([{ line: 0, cards: [] }]);
        expect(results.added).toHaveLength(1);
      }
      const added = (await h.db.item.findMany({ where: { listId: list } })).filter(
        (item) => !before.some((old) => old.id === item.id)
      );
      expect(new Set(added.map((item) => item.productId))).toEqual(new Set(['apple']));
    });
  });

  it('counts every route a member can call', () => {
    // Administrators, sign-in and pictures: no personal data of another person is behind them.
    const elsewhere =
      /^(admin|auth|categories|emoji|uploadthing|users)\/|^products\/(\[productId\]|bulk-import|move-category)\/|^products\/route.ts POST/;
    // The own account and the membership itself: membership.integration.test.ts. The upload of a
    // photo names no account but the one of the session: photo.integration.test.ts. The personal
    // pictures know no family: src/lib/personal-emoji.integration.test.ts.
    const membership =
      /^personal-emoji\/|^account\/(password\/route.ts POST|photo\/route.ts PUT|route.ts (PATCH|DELETE))|^family\/(invitation|join|leave|members)\/|^family\/(lists\/)?route.ts POST/;
    const covered = new Set([...calls.map(({ route }) => route), 'favorites/route.ts DELETE']);
    expect(
      routes.filter(
        (route) => !covered.has(route) && !elsewhere.test(route) && !membership.test(route)
      )
    ).toEqual([]);
    expect([...covered].filter((route) => !routes.includes(route))).toEqual([]);
  });

  describe('the switch (AC-12)', () => {
    const familyRoutes = routes.filter((route) => route.startsWith('family/'));

    it.each([undefined, '', '0', 'true', '1 ', '01', 'on'])(
      'the value %j is off: a typed 503 from every route, and no query at all',
      async (value) => {
        const before = await h.stateOf();
        vi.stubEnv('FAMILY_LISTS_ENABLED', value);
        const queries = vi.spyOn(pg.Client.prototype, 'query');
        for (const route of familyRoutes) {
          const [file, method] = route.split(' ');
          const handler = (await load(file))[method];
          const response = await as('anna', () =>
            handler(request(method, method === 'GET' ? undefined : { name: 'x', items: [] }), {
              params: Promise.resolve({
                listId: shared,
                itemId: 'x',
                userId: 'boris',
                productId: 'apple',
              }),
            })
          );
          expect([route, response.status]).toEqual([route, 503]);
          expect((await response.json()).code).toBe('FAMILY_OFF');
        }
        expect(queries).not.toHaveBeenCalled();
        // The same spy sees the queries of a request that is served.
        vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
        await familyApi('anna').family();
        expect(queries).toHaveBeenCalled();
        queries.mockRestore();
        expect(familyRoutes.length).toBeGreaterThan(15);
        expect(await h.stateOf()).toEqual(before);
      }
    );

    it('is read by every request, and everything is there again after it is on', async () => {
      const anna = familyApi('anna');
      const answers = async () => [
        await anna.family(),
        await anna.lists(),
        await anna.list(shared),
        await anna.notifications(),
      ];
      const before = await answers();
      vi.stubEnv('FAMILY_LISTS_ENABLED', '0');
      expect((await anna.family()).status).toBe(503);
      vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
      expect(await answers()).toEqual(before);
      expect(before[3].body.unread).toBe(1);
    });

    it('leaves the personal routes as they are', async () => {
      const personal = calls.filter(({ route }) =>
        /^(lists|favorites|history|search)\/.*GET/.test(route)
      );
      const answers = async () =>
        Promise.all(personal.map(async ({ run }) => (await run('anna', 'boris')).text()));
      const on = await answers();
      vi.stubEnv('FAMILY_LISTS_ENABLED', '0');
      expect(await answers()).toEqual(on);
      expect(personal.length).toBeGreaterThan(4);
    });

    // The products of the present answers are whole rows: a new column would appear in all of them.
    it('adds no field to the present answers', async () => {
      const present = calls.filter(({ route }) =>
        /^(lists|favorites|history|products|categories|account)\/.*GET/.test(route)
      );
      const answers = await Promise.all(
        present.map(async ({ route, run }) => [route, await (await run('anna', 'anna')).text()])
      );
      expect(answers.filter(([, text]) => text.includes('"categoryId"')).length).toBeGreaterThan(2);
      expect(
        answers.filter(([, text]) => text.includes('familyId')).map(([route]) => route)
      ).toEqual([]);
    });
  });
});
