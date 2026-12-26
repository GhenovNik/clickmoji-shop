// @vitest-environment node
import type { PrismaClient } from '@prisma/client';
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

    it('does not show a variant that has gone out of sight', async () => {
      before('VariantFavorite.upsert', () => giveVariantAway('gala'));
      expect(await star({ variantId: 'gala' })).toEqual(unknown);
      before('VariantFavorite.upsert', () => hideProduct('pear'));
      expect(await star({ variantId: 'conference' })).toEqual(unknown);
    });

    it('does not show a product that has gone out of sight', async () => {
      before('Favorite.upsert', () => hideProduct('plum'));
      expect(await star({ productId: 'plum' })).toEqual(unknown);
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
