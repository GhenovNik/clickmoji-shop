// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// AGE-1897 (finding 16): a repeated product save keeps the variant rows, so a starred variant stays
// starred (the favorite goes with a deleted row). Opt-in: set INTEGRATION_DATABASE_URL to a
// disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});
vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'admin', role: 'ADMIN' } } }),
}));

describe.skipIf(!url)('repeated save of product variants on PostgreSQL', () => {
  let db: PrismaClient;
  let userId: string;
  let categoryId: string;
  let productId: string;
  const tag = Math.random().toString(36).slice(2, 10);
  const gold = { name: 'Голд', nameEn: 'Gold' };
  const green = { name: 'Зелёный', nameEn: 'Green' };

  async function save(variants: unknown[]) {
    const { PUT } = await import('./[productId]/route');
    const response = await PUT(
      new Request(`http://localhost/api/products/${productId}`, {
        method: 'PUT',
        body: JSON.stringify({ name: `Киви ${tag}`, nameEn: `Kiwi ${tag}`, categoryId, variants }),
      }),
      { params: Promise.resolve({ productId }) }
    );
    expect(response.status).toBe(200);
    return response.json();
  }
  const rows = () =>
    db.productVariant.findMany({
      where: { productId },
      select: { id: true, name: true, emoji: true },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    userId = (await db.user.create({ data: { email: `variants-${tag}@example.test` } })).id;
    const order = 500000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({ data: { name: `В ${tag}`, nameEn: tag, emoji: '🧺', order } })
    ).id;
  });
  beforeEach(async () => {
    const data = { name: `Киви ${tag}`, nameEn: `Kiwi ${tag}`, emoji: '🥝', categoryId };
    productId = (await db.product.create({ data })).id;
  });
  afterAll(async () => {
    await cleanUp({
      user: () => db?.user.deleteMany({ where: { id: userId } }),
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      db: () => db?.$disconnect(),
    });
  });

  it.each([false, true])('keeps the row and its favorite (in a list: %s)', async (inList) => {
    await save([gold]);
    const first = await rows();
    expect(first).toHaveLength(1);
    const variantId = first[0]!.id;
    const favorite = await db.variantFavorite.create({ data: { userId, variantId } });
    if (inList) {
      await db.list.create({
        data: { name: 'Список', userId, items: { create: { productId, variantId } } },
      });
    }

    await save([gold]);

    expect(await rows()).toEqual(first);
    expect(await db.variantFavorite.findMany({ where: { userId, variantId } })).toEqual([favorite]);
  });

  // FR-9: the form drops the stored variant and adds a new one with the same names in one save. The
  // body is the same as that of a repeated save, so the stored variant stays.
  it.each([
    { inList: false, withNeighbour: false },
    { inList: true, withNeighbour: false },
    { inList: false, withNeighbour: true },
    { inList: true, withNeighbour: true },
  ])(
    'keeps a variant removed and added again by name (list: $inList, neighbour: $withNeighbour)',
    async ({ inList, withNeighbour }) => {
      const variant = await db.productVariant.create({
        data: {
          ...gold,
          productId,
          emoji: '🫐',
          imageUrl: 'https://utfs.io/f/gold-ru',
          imageUrlEn: 'https://utfs.io/f/gold-en',
          imageTextLocale: 'ru',
          localizedImages: { en: 'https://utfs.io/f/gold-en' },
        },
      });
      const favorite = await db.variantFavorite.create({
        data: { userId, variantId: variant.id, usageCount: 3 },
      });
      const items = () => db.item.findMany({ where: { productId } });
      if (inList) {
        await db.list.create({
          data: {
            name: 'Список',
            userId,
            items: { create: { productId, variantId: variant.id } },
          },
        });
      }
      const itemsBefore = await items();
      expect(itemsBefore).toHaveLength(inList ? 1 : 0);
      const neighbour = withNeighbour
        ? await db.productVariant.create({ data: { ...green, productId, emoji: '' } })
        : null;

      await save([...(neighbour ? [{ id: neighbour.id, ...green }] : []), gold]);

      const stored = await db.productVariant.findMany({ where: { productId } });
      expect(stored).toHaveLength(neighbour ? 2 : 1);
      expect(stored.filter(({ name }) => name === gold.name)).toEqual([variant]);
      if (neighbour) expect(stored.map(({ id }) => id)).toContain(neighbour.id);
      expect(await db.variantFavorite.findMany({ where: { variantId: variant.id } })).toEqual([
        favorite,
      ]);
      expect(await items()).toEqual(itemsBefore);
    }
  );

  it('keeps two equal variants as two rows and deletes one left out of the body', async () => {
    await save([gold, gold, green]);
    const first = await rows();
    expect(first).toHaveLength(3);

    await save([gold, gold, green]);
    expect(await rows()).toEqual(first);

    await save([gold, gold]);
    expect(await rows()).toEqual(first.filter(({ name }) => name === gold.name));
  });

  it('creates one row when the same new variant is saved twice at once', async () => {
    const answers = await Promise.all([save([gold]), save([gold])]);

    const ids = answers.map(({ variants }) => variants.map(({ id }: { id: string }) => id));
    const stored = (await rows()).map(({ id }) => id);
    expect(stored).toHaveLength(1);
    expect(ids).toEqual([stored, stored]);
  });

  it('keeps the stored emoji of a variant matched by its names', async () => {
    const old = await db.productVariant.create({ data: { ...gold, emoji: '🫐', productId } });

    await save([{ ...gold, emoji: '🥕' }]);

    expect(await rows()).toEqual([{ id: old.id, name: gold.name, emoji: '🫐' }]);
  });
});
