// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// No API answer shows the stored emoji of a product, a variant or a history snapshot (AGE-1979,
// AC-6), and an administrator who saves an old product does not change it (AC-8). Real routes and
// PostgreSQL: a mocked Prisma would return whatever the test gave it. The account export is the one
// exception. Opt-in: set INTEGRATION_DATABASE_URL to a disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;
const session = vi.hoisted(() => ({ user: { id: '', role: 'ADMIN' } }));

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});
vi.mock('@/lib/auth', () => ({ auth: async () => session }));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session }),
  requireAdmin: async () => ({ session }),
}));
vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: async () => undefined,
}));
vi.mock('@/lib/services/ai-products', () => ({
  parseShoppingListText: vi.fn(),
  analyzeSmartProduct: async ({ productName }: { productName: string }) => ({
    result: { nameRu: productName, nameEn: `${productName}en`, categoryName: 'x', emoji: '🥕' },
    promptVersion: 'test',
    model: 'fake',
  }),
  processProductBatch: async ({ productNames }: { productNames: string[] }) => ({
    products: productNames.map((name) => ({
      nameRu: name,
      nameEn: `${name}en`,
      categoryName: 'x',
      emoji: '🥕',
    })),
    promptVersion: 'test',
    model: 'fake',
  }),
}));

const PRODUCT_EMOJI = '🥝';
const VARIANT_EMOJI = '🫐';
const CATEGORY_EMOJI = '🧺';

describe.skipIf(!url)('stored product emoji', () => {
  let db: PrismaClient;
  let categoryId: string;
  let productId: string;
  let variantId: string;
  let listId: string;
  const tag = Math.random()
    .toString(36)
    .replace(/[^a-z]/g, '')
    .slice(0, 6);

  const request = (path: string, body?: unknown, method = 'POST') =>
    new Request(
      `http://localhost${path}`,
      body === undefined
        ? undefined
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    );
  const params = <T>(value: T) => ({ params: Promise.resolve(value) });

  /** Every `emoji`-like key of an answer with its path; only a category may have one. */
  function emojiKeys(value: unknown, path = ''): string[] {
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, inner]) => {
      const here = Array.isArray(value) ? path : `${path}.${key}`;
      const own = /emoji$/i.test(key) && typeof inner !== 'object' ? [here] : [];
      return [...own, ...emojiKeys(inner, here)];
    });
  }
  async function expectClean(response: Response) {
    expect(response.status).toBe(200);
    const body = await response.json();
    const text = JSON.stringify(body);
    for (const symbol of [PRODUCT_EMOJI, VARIANT_EMOJI, '🥕', '📦'])
      expect(text).not.toContain(symbol);
    expect(emojiKeys(body).filter((key) => !key.endsWith('category.emoji'))).toEqual([]);
    return body;
  }
  const stored = () =>
    db.product.findUniqueOrThrow({
      where: { id: productId },
      select: { emoji: true, variants: { select: { name: true, emoji: true } } },
    });

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    const order = 700000 + Math.floor(Math.random() * 90000);
    const names = { name: `Полка ${tag}`, nameEn: `Shelf ${tag}` };
    categoryId = (await db.category.create({ data: { ...names, emoji: CATEGORY_EMOJI, order } }))
      .id;
    session.user.id = (await db.user.create({ data: { email: `admin-${tag}@example.test` } })).id;
    const product = await db.product.create({
      data: {
        name: `Киви${tag}`,
        nameEn: `Kiwi${tag}`,
        emoji: PRODUCT_EMOJI,
        categoryId,
        variants: {
          create: { name: `Голд${tag}`, nameEn: `Gold${tag}`, emoji: VARIANT_EMOJI },
        },
      },
      include: { variants: true },
    });
    productId = product.id;
    variantId = product.variants[0].id;
    listId = (await db.list.create({ data: { name: 'Список', userId: session.user.id } })).id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await db.user.deleteMany({ where: { id: session.user.id } });
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });

  it('is absent from the catalogue and the search, while a category keeps its icon', async () => {
    const products = await import('@/app/api/products/route');
    const [product] = await expectClean(
      await products.GET(request(`/api/products?categoryId=${categoryId}`))
    );
    expect(product.category.emoji).toBe(CATEGORY_EMOJI);
    expect(product.variants).toHaveLength(1);

    const search = await import('@/app/api/search/route');
    const found = await expectClean(
      await search.GET(request(`/api/search?q=${encodeURIComponent(`Голд${tag}`)}`))
    );
    expect(found[0].matchedVariant.id).toBe(variantId);
  });

  it('is absent from favorites, the list and the history, and the snapshot keeps it', async () => {
    const favorites = await import('@/app/api/favorites/route');
    await expectClean(await favorites.POST(request('/api/favorites', { productId })));
    await expectClean(await favorites.POST(request('/api/favorites', { variantId })));
    expect(await expectClean(await favorites.GET(request('/api/favorites')))).toHaveLength(2);

    const items = await import('@/app/api/lists/[listId]/items/route');
    const { createdItems } = await expectClean(
      await items.POST(
        request(`/api/lists/${listId}/items`, { items: [{ productId, variantId }] }),
        params({ listId })
      )
    );
    const item = await import('@/app/api/lists/[listId]/items/[itemId]/route');
    await expectClean(
      await item.PUT(
        request(`/api/lists/${listId}/items/x`, { note: 'спелый' }, 'PUT'),
        params({ listId, itemId: createdItems[0].id })
      )
    );
    const list = await import('@/app/api/lists/[listId]/route');
    expect(
      (await expectClean(await list.GET(request(`/api/lists/${listId}`), params({ listId })))).items
    ).toHaveLength(1);

    const history = await import('@/app/api/history/route');
    const completed = await expectClean(await history.POST(request('/api/history', { listId })));
    expect(completed.items).toHaveLength(1);
    await expectClean(await history.GET(request('/api/history')));
    // The export of the account still copies these stored values.
    expect(
      await db.listHistoryItem.findFirstOrThrow({
        where: { productId },
        select: { productEmoji: true, variantEmoji: true },
      })
    ).toEqual({ productEmoji: PRODUCT_EMOJI, variantEmoji: VARIANT_EMOJI });
  });

  it('is absent from created products, which are stored without one', async () => {
    const products = await import('@/app/api/products/route');
    const created = await expectClean(
      await products.POST(
        request('/api/products', {
          name: `Хурма${tag}`,
          nameEn: `Persimmon${tag}`,
          categoryId,
          emoji: '🥕',
          variants: [{ name: 'Королёк', nameEn: 'Korolek', emoji: '🥕' }],
        })
      )
    );
    const smart = await import('@/app/api/products/smart-create/route');
    // No shared tail with the other names, or the search finds them as similar.
    const productName = `Фейхоа${[...tag].reverse().join('')}`;
    const proposalResponse = await smart.POST(
      request('/api/products/smart-create', {
        productName,
        categoryId,
        confirmation: { name: productName, rejected: [] },
      })
    );
    expect(proposalResponse.status).toBe(409);
    const { draft: smartDraft } = await proposalResponse.json();
    const { product } = await expectClean(
      await smart.POST(
        request('/api/products/smart-create', {
          productName,
          categoryId,
          draft: smartDraft,
          confirmation: { name: productName, rejected: [], draft: smartDraft },
        })
      )
    );
    const bulk = await import('@/app/api/products/bulk-import/route');
    await db.category.updateMany({ where: { id: categoryId }, data: { nameEn: 'x' } });
    const { results } = await expectClean(
      await bulk.POST(request('/api/products/bulk-import', { productNames: [`Личи${tag}`] }))
    );
    expect(results.success).toHaveLength(1);

    const rows = await db.product.findMany({
      where: { id: { in: [created.id, product.id, results.success[0].id] } },
      select: { emoji: true, variants: { select: { emoji: true } } },
    });
    expect(rows.map(({ emoji }) => emoji)).toEqual(['', '', '']);
    expect(rows.flatMap(({ variants }) => variants)).toEqual([{ emoji: '' }]);
  });

  it('stays in the database when an administrator saves an old product with variants', async () => {
    const before = await stored();
    const { PUT } = await import('@/app/api/products/[productId]/route');
    const variants = [{ id: variantId, name: `Голд${tag}`, nameEn: `Golden${tag}` }];
    // The current form sends no emoji; a window opened before the release may still send one.
    for (const extra of [{}, { emoji: '' }, { emoji: '🥕' }]) {
      await expectClean(
        await PUT(
          request(
            `/api/products/${productId}`,
            {
              name: `Киви${tag}`,
              nameEn: `Kiwi${tag}`,
              categoryId,
              ...extra,
              variants: variants.map((variant) => ({ ...variant, ...extra })),
            },
            'PUT'
          ),
          params({ productId })
        )
      );
      expect(await stored()).toEqual(before);
    }
    expect(before).toEqual({
      emoji: PRODUCT_EMOJI,
      variants: [{ name: `Голд${tag}`, emoji: VARIANT_EMOJI }],
    });
  });
});
