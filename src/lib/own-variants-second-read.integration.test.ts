// @vitest-environment node
import type { PrismaClient } from '@prisma/client';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { as, openFamilyDatabase, request, url } from '@/test/family-harness';
import { createHookedPrisma, type PrismaHooks } from '@/test/hooked-prisma';
import { ownDatabase } from '@/test/own-database';
import { exportAccountData } from './account';
import { findVariantNameCards, searchManyProducts } from './services/product-search';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

// FR-2 and FR-4 of AGE-1980: an answer that takes two reads. The hook changes what is visible
// between them, on the one client that the application uses.
describe.skipIf(!url)('what changes its visibility between two reads', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  let hooks: PrismaHooks;
  let prisma: PrismaClient;
  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
    ({ prisma, hooks } = createHookedPrisma(process.env.DATABASE_URL));
    vi.stubGlobal('prisma', prisma);
  });
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));
  beforeEach(async () => {
    hooks.before = async () => {};
    await h.seedPeople();
  });

  /** Runs `change` before the query of this name: before the `nth` one, or before `every` one. */
  const before = (
    name: string,
    change: () => Promise<unknown>,
    { nth = 1, every = false } = {}
  ) => {
    let seen = 0;
    hooks.before = async (query) => {
      if (query !== name) return;
      seen += 1;
      if (every || seen === nth) await change();
    };
  };
  const hideProduct = (id: string) =>
    h.db.product.update({ where: { id }, data: { isGlobal: false, createdById: 'boris' } });
  const giveVariantAway = (id: string) =>
    h.db.productVariant.update({ where: { id }, data: { createdById: 'boris' } });
  const variant = (id: string, productId: string, name: string, createdById?: string) =>
    h.db.productVariant.create({
      data: { id, productId, name, nameEn: name, emoji: '', createdById },
    });
  const product = (id: string, name: string) =>
    h.db.product.create({ data: { id, name, nameEn: name, emoji: '', categoryId: 'fruit' } });
  const idOf = (card: { id: string; matchedVariant: { id: string } | null }) =>
    card.matchedVariant?.id ?? card.id;

  describe('the ordinary search', () => {
    const search = async (scope: { userId: string } | { familyId: string }) =>
      (await searchManyProducts({ terms: ['груша', 'слива', 'гала'], locale: 'ru', ...scope })).map(
        (cards) => cards.map(idOf)
      );

    it.each(['a person', 'a family'])('leaves out what %s does not see any more', async (who) => {
      const { id: familyId } = await h.db.family.create({ data: { name: 'Семья' } });
      const scope = who === 'a family' ? { familyId } : { userId: 'anna' };
      expect(await search(scope)).toEqual([['pear'], ['plum'], ['gala']]);
      before('Product.findMany', async () => {
        await hideProduct('pear');
        await giveVariantAway('gala');
      });
      expect(await search(scope)).toEqual([[], ['plum'], []]);
    });

    it('leaves out a variant whose product is not visible any more', async () => {
      before('Product.findMany', () => hideProduct('apple'));
      expect(await search({ userId: 'anna' })).toEqual([['pear'], ['plum'], []]);
    });

    it('fails, and does not answer «nothing found», when the second read fails', async () => {
      before('Product.findMany', () => Promise.reject(new Error('lost')));
      await expect(search({ userId: 'anna' })).rejects.toThrow('lost');
    });
  });

  describe('the decision about a name', () => {
    const ask = async (name: string) => {
      const parent = { id: 'apple', name: 'Яблоко' };
      const cards = await findVariantNameCards({ name, parent, locale: 'ru', userId: 'anna' });
      return { taken: cards.taken.map(idOf), similar: cards.similar.map(idOf) };
    };

    it('finds the name taken by another card when the first one has gone', async () => {
      before('Product.findMany', async () => {
        await hideProduct('pear');
        await product('pear-2', 'Груша');
      });
      expect(await ask('Груша')).toEqual({ taken: ['pear-2'], similar: [] });

      await variant('red', 'apple', 'Красный');
      before('Product.findMany', async () => {
        await giveVariantAway('red');
        await variant('red-2', 'apple', 'Красный');
      });
      expect(await ask('Красный')).toEqual({ taken: ['red-2'], similar: [] });
    });

    it('asks about the similar cards of now', async () => {
      await variant('white', 'pear', 'Белый');
      before('Product.findMany', async () => {
        await hideProduct('pear');
        await variant('white-2', 'plum', 'Белый');
      });
      expect(await ask('Белый')).toEqual({ taken: [], similar: ['white-2'] });
    });

    it('finds the name free only by a reading in which nothing has gone', async () => {
      before('Product.findMany', () => hideProduct('pear'));
      expect(await ask('Груша')).toEqual({ taken: [], similar: [] });
    });

    it('refuses the save when the cards go at every reading, and it may be repeated', async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      let last = 0;
      await product('kiwi-0', 'Киви');
      before(
        'Product.findMany',
        async () => {
          await hideProduct(`kiwi-${last}`);
          last += 1;
          await product(`kiwi-${last}`, 'Киви');
        },
        { every: true }
      );
      const { POST } = await import('@/app/api/products/[productId]/variants/route');
      const press = async () => {
        const response = await as('anna', () =>
          POST(request('POST', { name: 'Киви' }), {
            params: Promise.resolve({ productId: 'apple' }),
          })
        );
        return { status: response.status, body: await response.json() };
      };
      expect(await press()).toMatchObject({ status: 503, body: { code: 'PRODUCT_SEARCH_FAILED' } });
      expect(await h.db.productVariant.count({ where: { name: 'Киви' } })).toBe(0);
      hooks.before = async () => {};
      expect(await press()).toMatchObject({ status: 409, body: { canReject: false } });
      quiet.mockRestore();
    });
  });

  it.each([1, 2])('the history shows a variant whole or not at all (read %i)', async (nth) => {
    await variant('mine', 'apple', 'Мой', 'anna');
    await h.db.listHistory.create({
      data: {
        id: 'entry',
        userId: 'anna',
        listName: 'Мой',
        items: {
          create: {
            productId: 'apple',
            variantId: 'mine',
            productName: 'Яблоко',
            productEmoji: '',
            categoryName: 'Фрукты',
            variantName: 'Мой',
            addedAt: new Date(),
          },
        },
      },
    });
    before('ProductVariant.findMany', () => giveVariantAway('mine'), { nth });
    const { GET } = await import('@/app/api/history/route');
    const [{ items }] = await (await as('anna', () => GET(request('GET')))).json();
    const { variantName, isOwn, variantPicture } = items[0];
    expect([
      [null, false, false],
      ['Мой', true, true],
    ]).toContainEqual([variantName, isOwn, variantPicture !== null]);
  });

  describe('a new star', () => {
    const star = async (body: object) => {
      const { POST } = await import('@/app/api/favorites/route');
      const response = await as('anna', () => POST(request('POST', body)));
      return { status: response.status, body: await response.json() };
    };
    const unknown = { status: 404, body: { error: 'Product not found' } };

    const stars = async () => [
      await h.db.favorite.findMany(),
      await h.db.variantFavorite.findMany(),
    ];
    const CASES: [what: string, body: object, query: string, change: () => Promise<unknown>][] = [
      [
        'a variant that becomes the own one of another person',
        { variantId: 'gala' },
        'VariantFavorite.upsert',
        () => giveVariantAway('gala'),
      ],
      [
        'a variant whose product is hidden',
        { variantId: 'gala' },
        'VariantFavorite.upsert',
        () => hideProduct('apple'),
      ],
      [
        'a product that is hidden',
        { productId: 'apple' },
        'Favorite.upsert',
        () => hideProduct('apple'),
      ],
    ];

    it.each(CASES)('is not left behind for %s', async (_what, body, query, change) => {
      before(query, change);
      expect(await star(body)).toEqual(unknown);
      expect(await stars()).toEqual([[], []]);
    });

    it.each(CASES)('is not counted once more for %s', async (_what, body, query, change) => {
      expect((await star(body)).status).toBe(200);
      const kept = await stars();
      before(query, change);
      expect(await star(body)).toEqual(unknown);
      expect(await stars()).toEqual(kept);
      hooks.before = async () => {};
      expect(await star(body)).toEqual(unknown);
      expect(await stars()).toEqual(kept);
    });

    it.each([
      [
        'a variant',
        { variantId: 'gala' },
        'VariantFavorite.upsert',
        () => h.db.productVariant.delete({ where: { id: 'gala' } }),
      ],
      [
        'the product of a variant',
        { variantId: 'gala' },
        'VariantFavorite.upsert',
        () => h.db.product.delete({ where: { id: 'apple' } }),
      ],
      [
        'a product',
        { productId: 'apple' },
        'Favorite.upsert',
        () => h.db.product.delete({ where: { id: 'apple' } }),
      ],
    ] as typeof CASES)('answers as for an unknown id when %s is deleted', async (...one) => {
      const [, body, query, change] = one;
      for (const starred of [false, true]) {
        await h.seedPeople();
        hooks.before = async () => {};
        if (starred) expect((await star(body)).status).toBe(200);
        before(query, change);
        expect(await star(body)).toEqual(unknown);
        // The star of a deleted row goes with it.
        expect(await stars()).toEqual([[], []]);
      }
    });

    it('still fails, and is not taken for an unknown id, when the write itself fails', async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      before('Favorite.upsert', () => Promise.reject(new Error('lost')));
      expect((await star({ productId: 'apple' })).status).toBe(500);
      expect(await stars()).toEqual([[], []]);
      quiet.mockRestore();
    });
  });

  describe('the list of stars', () => {
    /** Runs `change` before the statement that loads the rows of `table` by their ids. */
    const beforeRowsOf = (table: string, change: () => Promise<unknown>) => {
      const query = pg.Client.prototype.query;
      let done = false;
      return vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const text = (args[0] as { text?: string } | undefined)?.text ?? '';
        // Prisma asks for the rows of an empty list too, with `IN (NULL)`: that is not the one.
        if (!done && text.startsWith(`SELECT "public"."${table}"`) && text.includes('IN ($1)')) {
          done = true;
          await change();
        }
        return Reflect.apply(query, this, args);
      } as never);
    };
    const list = async () => {
      const { GET } = await import('@/app/api/favorites/route');
      const response = await as('anna', () => GET(request('GET')));
      expect(response.status).toBe(200);
      return response.json();
    };

    it.each([
      ['product_variants', () => giveVariantAway('gala')],
      ['products', () => hideProduct('apple')],
    ])('leaves out a variant that goes before the read of %s', async (table, change) => {
      await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: 'gala' } });
      expect(await list()).toHaveLength(1);
      const spy = beforeRowsOf(table, change);
      try {
        expect(await list()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    it('leaves out a product that goes before the read of its row', async () => {
      await h.db.favorite.create({ data: { userId: 'anna', productId: 'apple' } });
      expect(await list()).toHaveLength(1);
      const spy = beforeRowsOf('products', () => hideProduct('apple'));
      try {
        expect(await list()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('the export names the product of an own variant only while it is visible', async () => {
    await variant('mine', 'apple', 'Мой', 'anna');
    const products = async () =>
      (await exportAccountData('anna'))!.createdVariants.map(({ product }) => product?.id ?? null);
    expect(await products()).toEqual(['apple']);
    // The first read of products is the one of the person's own products.
    before('Product.findMany', () => hideProduct('apple'), { nth: 2 });
    expect(await products()).toEqual([null]);
  });
});
