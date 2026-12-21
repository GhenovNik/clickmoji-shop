// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The bulk-import report is read by the administrator, so every reason in it is in the
// interface language, and so is the category name; counts, ids and both product names are data.

const doubles = vi.hoisted(() => ({
  processProductBatch: vi.fn(),
  // Names of the shared catalogue and of users' private products.
  existing: new Set<string>(),
  personal: new Set<string>(),
  created: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'admin-1', role: 'ADMIN' } } }),
}));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: 0 }) };
});

vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: async () => null }));

vi.mock('@/lib/services/ai-products', () => ({
  processProductBatch: doubles.processProductBatch,
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    category: {
      findMany: async () => [{ id: 'drinks', name: 'Напитки', nameEn: 'Drinks' }],
    },
    product: {
      findFirst: async ({
        where,
      }: {
        where: { isGlobal?: boolean; OR: Array<{ name?: string }> };
      }) =>
        where.OR.some(
          ({ name }) =>
            name &&
            ((where.isGlobal !== false && doubles.existing.has(name)) ||
              (where.isGlobal !== true && doubles.personal.has(name)))
        )
          ? { id: 'old' }
          : null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        doubles.created.push(data);
        // The column defaults to a shared product.
        (data.isGlobal === false ? doubles.personal : doubles.existing).add(String(data.name));
        return { id: 'new-1', ...data };
      },
    },
  },
}));

const { POST } = await import('./route');

function runImport(locale: 'ru' | 'en') {
  return POST(
    new Request('http://localhost:3000/api/products/bulk-import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
      body: JSON.stringify({ productNames: ['Тархун', 'Квас', 'Шуруп'] }),
    })
  );
}

beforeEach(() => {
  process.env.GEMINI_API_KEY = 'test-key';
  doubles.existing = new Set(['Квас']);
  doubles.personal = new Set();
  doubles.created = [];
  doubles.processProductBatch.mockResolvedValue({
    products: [
      { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Drinks' },
      { nameRu: 'Квас', nameEn: 'Kvass', categoryName: 'Drinks' },
      { nameRu: 'Шуруп', nameEn: 'Screw', categoryName: 'Hardware' },
    ],
    promptVersion: 'v',
    model: 'm',
  });
});

describe('POST /api/products/bulk-import report language', () => {
  it.each([
    [
      'ru' as const,
      'Напитки',
      'Категория «Hardware» не найдена',
      'Такой товар уже есть',
      'Импортировано товаров: 1, пропущено дублей: 1, с ошибкой: 1',
    ],
    [
      'en' as const,
      'Drinks',
      'Category "Hardware" not found',
      'Product already exists',
      'Imported 1 product, 1 skipped (duplicates), 1 failed',
    ],
  ])('%s', async (locale, categoryName, failedReason, skippedReason, message) => {
    const response = await runImport(locale);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.message).toBe(message);
    expect(body).toMatchObject({ promptVersion: 'v', model: 'm' });
    expect(body.results.success).toEqual([
      {
        id: 'new-1',
        name: 'Тархун',
        nameEn: 'Tarragon soda',
        category: categoryName,
      },
    ]);
    expect(body.results.skipped).toEqual([
      { name: 'Квас', nameEn: 'Kvass', reason: skippedReason },
    ]);
    expect(body.results.failed).toEqual([
      {
        product: { nameRu: 'Шуруп', nameEn: 'Screw', categoryName: 'Hardware' },
        reason: failedReason,
      },
    ]);
  });
});

describe('POST /api/products/bulk-import duplicates', () => {
  it("creates a shared product next to a user's private one with the same name", async () => {
    doubles.personal = new Set(['Тархун']);

    const { results } = await (await runImport('ru')).json();

    expect(results.success.map(({ name }: { name: string }) => name)).toEqual(['Тархун']);
    expect(results.skipped.map(({ name }: { name: string }) => name)).toEqual(['Квас']);
    expect(doubles.created[0]!.isGlobal).not.toBe(false);
  });

  it('skips a name repeated inside one batch', async () => {
    const soda = { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Drinks' };
    doubles.processProductBatch.mockResolvedValue({
      products: [soda, soda],
      promptVersion: 'v',
      model: 'm',
    });

    const { results } = await (await runImport('ru')).json();

    expect(results.success).toHaveLength(1);
    expect(results.skipped).toHaveLength(1);
  });
});
