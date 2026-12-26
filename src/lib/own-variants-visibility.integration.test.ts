// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { as, makeFamily, makeList, openFamilyDatabase, request, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import { newImportRequestId } from '@/lib/import-request';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);
vi.mock('@/lib/services/ai-products', () => ({
  analyzeSmartProduct: async () => {
    throw new Error('no provider in this test');
  },
}));

const OWN = 'own-anna';
const UNKNOWN = 'no-such-variant';
const NAME = 'Тайная антоновка';
/** Anything that tells of the own variant of anna. Its owner is looked for in every variant object. */
const SECRET = /own-anna|антоновка/i;

type Params = Record<string, string>;
type Handler = (request: Request, context: { params: Promise<Params> }) => Promise<Response>;
const ROUTES = import.meta.glob<Record<string, Handler>>('/src/app/api/**/route.ts');

/** `null` is a visitor without a session, `guest` a guest session. */
type Viewer = 'anna' | 'boris' | 'carl' | 'admin' | 'guest' | null;

async function call(
  viewer: Viewer,
  route: string,
  { params = {}, body, query = '' }: { params?: Params; body?: unknown; query?: string } = {}
) {
  const [file, method] = route.split(' ');
  const handler = (await ROUTES[`/src/app/api/${file}/route.ts`]())[method];
  const run = () =>
    handler(request(method, body, { path: `/api/x?${query}` }), {
      params: Promise.resolve(params),
    });
  const response = await (viewer === null ? run() : as(viewer, run, viewer === 'guest'));
  return { status: response.status, text: await response.text() };
}
/** Without what differs between two equal requests: times and the ids of new rows. */
const plain = ({ status, text }: { status: number; text: string }) =>
  `${status} ${text
    .replace(/"\d{4}-\d\d-\d\dT[^"]*"/g, '"T"')
    .replace(/"createdAt":\d+/g, '"createdAt":0')
    .replace(/"c[a-z0-9]{24}"/g, '"ID"')}`;

/** Every variant object of an answer, wherever it stands. */
function variantsOf(value: unknown, found: Record<string, unknown>[] = []) {
  if (Array.isArray(value)) value.forEach((one) => variantsOf(one, found));
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'variants' && Array.isArray(child)) found.push(...child);
      if ((key === 'variant' || key === 'matchedVariant') && child) found.push(child);
      variantsOf(child, found);
    }
  }
  return found;
}

// AC-2 and AC-6 of AGE-1980 on real PostgreSQL, through the real routes.
// The first test loads every route, which takes seconds on a busy computer.
describe.skipIf(!url)('an own variant of a product', { timeout: 30_000 }, () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  let familyList: string;

  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
    for (const name of ['GOOGLE_GENAI_API_KEY', 'GEMINI_API_KEY']) vi.stubEnv(name, '');
  });
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));

  const row = async () =>
    (
      await h.db.$queryRaw<{ row: unknown }[]>`
        SELECT to_jsonb(v) AS row FROM product_variants v WHERE id = ${OWN}`
    )[0]?.row;
  const insertOwn = (id: string, owner: string, productId: string, name: string, at: string) =>
    h.db.$executeRaw`
      INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "createdAt", "updatedAt")
      VALUES (${id}, ${name}, ${name}, '', ${productId}, ${owner}, ${new Date(at)}, now())`;

  /**
   * Everybody has an item, a star and a purchase that name the variant of anna: rows no route of
   * today writes for another person, and the ones that would show it if a reader forgot the rule.
   * Without `own` it is the same world in which the variant never was.
   */
  async function seed({ own }: { own: boolean }) {
    await h.seedPeople();
    await h.db.user.create({ data: { id: 'guest', email: 'guest@example.test', isGuest: true } });
    // Older than the shared variant of the same product: age alone must not put it first.
    if (own) await insertOwn(OWN, 'anna', 'apple', NAME, '2020-01-01T00:00:00Z');
    await makeFamily('anna', 'boris');
    familyList = await makeList('anna', 'Общий', ['apple']);
    const variantId = own ? OWN : null;
    for (const id of ['anna', 'boris', 'carl', 'admin', 'guest']) {
      await h.db.list.create({
        data: {
          id: `${id}-list`,
          name: 'Мой',
          userId: id,
          isActive: true,
          items: { create: { id: `${id}-item`, productId: 'apple', variantId } },
        },
      });
      await h.db.variantFavorite.createMany({
        data: [...(own ? [OWN] : []), 'conference'].map((starred) => ({
          userId: id,
          variantId: starred,
        })),
      });
      await h.db.listHistory.create({
        data: {
          id: `${id}-history`,
          userId: id,
          listId: `${id}-list`,
          listName: 'Вчера',
          items: {
            create: {
              id: `${id}-bought`,
              productId: 'apple',
              variantId,
              productName: 'Яблоко',
              productEmoji: '',
              categoryName: 'Фрукты',
              ...(own && id === 'anna' && { variantName: NAME, variantNameEn: NAME }),
              addedAt: new Date(),
            },
          },
        },
      });
    }
  }
  beforeEach(() => seed({ own: true }));

  const q = (name: string) => `q=${encodeURIComponent(name)}`;
  /** Every answer that lists or shows variants, with the names a stranger would try. */
  const readings = (id: string): [string, Parameters<typeof call>[2]?][] => [
    ['products GET'],
    ['products GET', { query: 'categoryId=fruit' }],
    ['search GET', { query: q(NAME) }],
    ['search GET', { query: q('Яблоко') }],
    ['search GET', { query: `${q(`Apple ${NAME}`)}&locale=es` }],
    ['lists GET'],
    ['lists/[listId] GET', { params: { listId: `${id}-list` } }],
    ['history GET'],
    ['favorites GET'],
    ['account/export GET'],
    ['products/smart-create POST', { body: { productName: 'Яблоко' } }],
    [
      'lists/import-text POST',
      { body: { listId: `${id}-list`, requestId: newImportRequestId(), text: `Яблоко ${NAME}` } },
    ],
    [
      'lists/import-text POST',
      { body: { listId: `${id}-list`, requestId: newImportRequestId(), text: 'Яблоко' } },
    ],
    [
      'lists/[listId]/items/[itemId] PUT',
      { params: { listId: `${id}-list`, itemId: `${id}-item` }, body: { note: 'x' } },
    ],
    ['history/[historyId]/restore POST', { params: { historyId: `${id}-history` }, body: {} }],
    ['history POST', { body: { listId: `${id}-list` } }],
  ];
  const familyReadings = (): [string, Parameters<typeof call>[2]?][] => [
    ['family/search GET', { query: q(NAME) }],
    ['family/search GET', { query: q('Яблоко') }],
    ['family/lists/[listId] GET', { params: { listId: familyList } }],
    [
      'family/lists/[listId]/import POST',
      { params: { listId: familyList }, body: { requestId: newImportRequestId(), text: 'Яблоко' } },
    ],
    [
      'family/lists/[listId]/import POST',
      {
        params: { listId: familyList },
        body: { requestId: newImportRequestId(), text: `Яблоко ${NAME}` },
      },
    ],
  ];

  it.each<Viewer>(['boris', 'carl', 'admin', 'guest', null])(
    'gives %s the very answers there are without it',
    async (viewer) => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      const id = viewer ?? 'nobody';
      const answers = async () => {
        const calls = [...readings(id), ...(viewer === 'boris' ? familyReadings() : [])];
        const all = [];
        for (const [route, options] of calls) {
          all.push(`${route} ${plain(await call(viewer, route, options))}`);
        }
        return all;
      };
      const before = await row();
      const withIt = await answers();
      expect(await row()).toEqual(before);
      for (const answer of withIt) {
        // The import repeats the line the person typed.
        expect(answer).not.toMatch(/import/.test(answer) ? OWN : SECRET);
      }
      if (viewer) {
        const restored = await h.db.item.findMany({
          where: { list: { userId: id, id: { not: `${id}-list` } } },
        });
        // A guest restores nothing (AGE-2113).
        expect(restored).toMatchObject(
          viewer === 'guest' ? [] : [{ productId: 'apple', variantId: null }]
        );
        const copies = await h.db.listHistoryItem.findMany({
          where: { history: { userId: id }, id: { not: `${id}-bought` } },
        });
        for (const { variantId, variantName } of copies) {
          expect([variantId, variantName]).toEqual([null, null]);
        }
      }

      await seed({ own: false });
      expect(withIt).toEqual(await answers());
      quiet.mockRestore();
    }
  );

  /** Every request that can name a variant by its id. */
  const naming = (id: string, variantId: string): [string, Parameters<typeof call>[2]][] => [
    [
      'lists/[listId]/items POST',
      { params: { listId: `${id}-list` }, body: { items: [{ productId: 'apple', variantId }] } },
    ],
    ['favorites POST', { body: { variantId } }],
    ['favorites POST', { body: { productId: variantId } }],
    ['favorites DELETE', { query: `variantId=${variantId}` }],
    [
      'lists/import-text POST',
      {
        body: {
          listId: `${id}-list`,
          requestId: newImportRequestId(),
          text: 'Яблоко',
          choices: [{ line: 0, pick: { productId: 'apple', variantId } }],
        },
      },
    ],
    [
      'products/[productId]/variants/[variantId] PATCH',
      { params: { productId: 'apple', variantId }, body: { name: 'Моё имя' } },
    ],
    [
      'products/[productId]/variants/[variantId] DELETE',
      { params: { productId: 'apple', variantId } },
    ],
    [
      'products/[productId] PUT',
      {
        params: { productId: 'apple' },
        body: {
          name: 'Яблоко',
          nameEn: 'Apple',
          variants: [
            { id: 'gala', name: 'Гала', nameEn: 'Gala' },
            { id: variantId, name: 'Захват', nameEn: 'Taken over' },
          ],
        },
      },
    ],
    [
      'family/lists/[listId]/items POST',
      { params: { listId: familyList }, body: { items: [{ productId: 'apple', variantId }] } },
    ],
    [
      'family/lists/[listId]/import POST',
      {
        params: { listId: familyList },
        body: {
          requestId: newImportRequestId(),
          text: 'Яблоко',
          choices: [{ line: 0, pick: { productId: 'apple', variantId } }],
        },
      },
    ],
  ];

  it.each<Viewer>(['boris', 'carl', 'admin', 'guest', null])(
    'is to %s an id that does not exist',
    async (viewer) => {
      const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
      const id = viewer ?? 'nobody';
      const before = await row();
      const theirs = naming(id, OWN);
      const nobodys = naming(id, UNKNOWN);
      for (const [index, [route, options]] of theirs.entries()) {
        const answer = plain(await call(viewer, route, options));
        const [other, unknown] = nobodys[index];
        expect([route, answer]).toEqual([other, plain(await call(viewer, other, unknown))]);
        expect(answer).not.toMatch(SECRET);
        expect([route, await row()]).toEqual([route, before]);
      }
      const written = JSON.stringify(logs.mock.calls);
      expect(written).not.toMatch(/антоновка|createdById/i);
      logs.mockRestore();
    }
  );

  it('is not addressed through a family list even by its owner', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [index, [route, options]] of naming('anna', OWN).entries()) {
      if (!route.startsWith('family/')) continue;
      expect(plain(await call('anna', route, options))).toBe(
        plain(await call('anna', route, naming('anna', UNKNOWN)[index][1]))
      );
    }
    for (const [route, options] of familyReadings()) {
      const { text } = await call('anna', route, options);
      expect(text).not.toContain(OWN);
      expect(variantsOf(JSON.parse(text)).every(({ isOwn }) => isOwn === false)).toBe(true);
    }
    expect(await h.db.familyItem.count({ where: { variantId: OWN } })).toBe(0);
    quiet.mockRestore();
  });

  it('is shown to its owner with one mark, after the shared ones, and without its owner', async () => {
    await insertOwn('own-early', 'anna', 'apple', 'Белый налив', '2019-01-01T00:00:00Z');
    const answers = new Map<string, Record<string, unknown>[]>();
    for (const [route, options] of readings('anna')) {
      const { status, text } = await call('anna', route, options);
      expect([route, status < 500]).toEqual([route, true]);
      const variants = variantsOf(JSON.parse(text));
      if (route !== 'account/export GET') {
        for (const variant of variants) {
          expect([route, 'createdById' in variant]).toEqual([route, false]);
          expect([route, variant.id, variant.isOwn]).toEqual([
            route,
            variant.id,
            String(variant.id).startsWith('own-'),
          ]);
        }
      }
      answers.set(route, variants);
    }
    for (const route of [
      'products GET',
      'search GET',
      'lists/[listId] GET',
      'favorites GET',
      'products/smart-create POST',
    ]) {
      expect([route, answers.get(route)!.some(({ id }) => id === OWN)]).toEqual([route, true]);
    }
    const { text } = await call('anna', 'products GET');
    const apple = JSON.parse(text).find(({ id }: { id: string }) => id === 'apple');
    expect(apple.variants.map(({ id }: { id: string }) => id)).toEqual(['gala', 'own-early', OWN]);
    const [card] = JSON.parse((await call('anna', 'search GET', { query: q('Яблоко') })).text);
    expect(card.variants.map(({ id }: { id: string }) => id)).toEqual(['gala', 'own-early', OWN]);
  });

  it('is bought, completed, starred and restored by its owner like a shared one', async () => {
    const list = { listId: 'anna-list' };
    const added = await call('anna', 'lists/[listId]/items POST', {
      params: list,
      body: { items: [{ productId: 'apple', variantId: OWN }] },
    });
    expect(added.status).toBe(200);
    const [item] = JSON.parse(added.text).createdItems;
    const bought = await call('anna', 'lists/[listId]/items/[itemId] PUT', {
      params: { ...list, itemId: item.id },
      body: { isPurchased: true },
    });
    expect(JSON.parse(bought.text)).toMatchObject({ variantId: OWN, isPurchased: true });
    const star = await call('anna', 'favorites POST', { body: { variantId: OWN } });
    expect(JSON.parse(star.text)).toMatchObject({
      usageCount: 1,
      variant: { id: OWN, name: NAME, isOwn: true },
    });
    const completed = JSON.parse((await call('anna', 'history POST', { body: list })).text);
    expect(completed.items).toHaveLength(2);
    expect(completed.items[0]).toMatchObject({ variantId: OWN, variantName: NAME, isOwn: true });
    const history = JSON.parse((await call('anna', 'history GET')).text);
    expect(history[0].items[0]).toMatchObject({ variantName: NAME, isOwn: true });
    const restored = await call('anna', 'history/[historyId]/restore POST', {
      params: { historyId: completed.id },
      body: {},
    });
    expect(JSON.parse(restored.text)).toMatchObject({ createdCount: 2, skippedCount: 0 });
    expect(await h.db.item.count({ where: { list: { userId: 'anna' }, variantId: OWN } })).toBe(2);
  });

  it('is left whole by the product editor, whatever the form sends', async () => {
    await insertOwn('own-admin', 'admin', 'apple', 'Гала', '2020-01-01T00:00:00Z');
    await h.db.item.deleteMany({ where: { variantId: OWN } });
    const own = () =>
      h.db.$queryRaw`SELECT to_jsonb(v) AS row FROM product_variants v
        WHERE "createdById" IS NOT NULL ORDER BY id`;
    const before = await own();
    const put = (variants: unknown) =>
      call('admin', 'products/[productId] PUT', {
        params: { productId: 'apple' },
        body: { variants },
      });
    const forged = { id: OWN, name: 'Захват', nameEn: 'Taken over', nameEs: 'Tomado' };
    const kept = JSON.parse((await put([forged, { name: 'Гала', nameEn: 'Gala' }])).text);
    expect(kept.variants).toMatchObject([{ id: 'gala', name: 'Гала', isOwn: false }]);
    expect(await own()).toEqual(before);
    // A name that only an own variant has is a new shared one, not that row.
    const added = JSON.parse((await put([{ name: NAME, nameEn: NAME }])).text);
    expect(added.variants).toHaveLength(1);
    expect(added.variants[0]).toMatchObject({ name: NAME, isOwn: false });
    expect([OWN, 'gala']).not.toContain(added.variants[0].id);
    expect(JSON.parse((await put([])).text).variants).toEqual([]);
    expect(await own()).toEqual(before);
    expect(await h.db.productVariant.count({ where: { id: { in: ['gala'] } } })).toBe(0);
  });
});
