// @vitest-environment node
import { answerVisibleCards } from '@/test/fake-visible-cards';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newImportRequestId } from '@/lib/import-request';
import { createFakeCatalog } from '@/test/fake-catalog-db';

// The shared daily AI budget is covered by src/app/api/ai-daily-quota.test.ts.
vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: async () => null }));

// A product with isGlobal=false belongs to its creator only: GET /api/products and /api/search
// already hide it from everyone else. These tests pin the same rule on the routes that accept a
// product id or look a product up by name.

type ProductRow = {
  id: string;
  name: string;
  nameEn: string;
  isGlobal: boolean;
  createdById: string | null;
};

const PRODUCTS: ProductRow[] = [
  { id: 'global-1', name: 'Молоко', nameEn: 'Milk', isGlobal: true, createdById: null },
  {
    id: 'private-a',
    name: 'Сыр бабушки Ани',
    nameEn: 'Grandma Anya cheese',
    isGlobal: false,
    createdById: 'user-a',
  },
  { id: 'private-b', name: 'Мой хлеб', nameEn: 'My bread', isGlobal: false, createdById: 'user-b' },
];

// Minimal Prisma `where` semantics: field equality, `in`, `equals` (with mode), OR and AND.
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') {
      return (value as Record<string, unknown>[]).some((clause) => matches(row, clause));
    }
    if (key === 'AND') {
      return (value as Record<string, unknown>[]).every((clause) => matches(row, clause));
    }
    if (value && typeof value === 'object' && 'in' in value) {
      return (value.in as unknown[]).includes(row[key]);
    }
    if (value && typeof value === 'object' && 'equals' in value) {
      const insensitive = (value as { mode?: string }).mode === 'insensitive';
      const fold = (v: unknown) => (insensitive ? String(v).toLowerCase() : v);
      return fold(row[key]) === fold(value.equals);
    }
    return row[key] === value;
  });
}

const findProduct = async ({ where }: { where: Record<string, unknown> }) =>
  PRODUCTS.find((row) => matches(row, where)) ?? null;

const doubles = vi.hoisted(() => ({
  requireUser: vi.fn(),
  analyzeSmartProduct: vi.fn(),
  parseShoppingListText: vi.fn(),
  createProduct: vi.fn(),
  createItem: vi.fn(),
  upsertFavorite: vi.fn(),
}));

vi.mock('@/lib/auth-guards', () => ({
  requireUser: doubles.requireUser,
  requireAdmin: doubles.requireUser,
}));

// The search itself runs on PostgreSQL in product-search.integration.test.ts.
vi.mock('@/lib/services/product-search', () => {
  const { state, search } = createFakeCatalog();
  state.products = PRODUCTS.map((product) => ({ ...product, categoryId: 'cat-dairy' }));
  return search;
});

vi.mock('@/lib/prisma', async () => ({
  prisma: {
    importRequest: (await import('@/test/fake-import-requests')).createFakeImportRequests()
      .importRequest,
    list: {
      findUnique: async () => ({ id: 'list-b', userId: 'user-b' }),
    },
    product: {
      findUnique: (args: { where: Record<string, unknown> }) => findProduct(args),
      findFirst: (args: { where: Record<string, unknown> }) => findProduct(args),
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        PRODUCTS.filter((row) => matches(row, where)),
      create: doubles.createProduct,
    },
    productVariant: { findUnique: async () => null, findMany: async () => [] },
    item: {
      create: doubles.createItem,
      findMany: async () => [],
      createManyAndReturn: async ({ data }: { data: Array<{ productId: string }> }) =>
        Promise.all(data.map((row) => doubles.createItem({ data: row }))),
    },
    // List row lock taken before items are inserted (lockOwnedList), and no stored import steps.
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) =>
      answerVisibleCards(query, values, PRODUCTS, []) ?? [
        { id: 'list-b', name: 'Покупки', steps: 0, bytes: 0 },
      ],
    $executeRaw: async () => 1,
    $transaction: async (run: (tx: unknown) => unknown) => {
      const { prisma } = await import('@/lib/prisma');
      return run(prisma);
    },
    favorite: { upsert: doubles.upsertFavorite },
    user: {
      findUnique: async () => ({ id: 'user-b', role: 'USER', createdProductsCount: 0 }),
      updateMany: async () => ({ count: 1 }),
    },
    category: {
      findUnique: async () => ({ id: 'cat-1' }),
      findMany: async () => [{ id: 'cat-1', name: 'Молочное', nameEn: 'Dairy', order: 1 }],
    },
  },
}));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }) };
});

vi.mock('@/lib/services/ai-products', () => ({
  analyzeSmartProduct: doubles.analyzeSmartProduct,
  parseShoppingListText: doubles.parseShoppingListText,
}));

vi.mock('@/lib/services/emoji-assets', () => ({
  generateAndUploadEmojiAsset: async () => {
    throw new Error('emoji generation must not run in this test');
  },
}));

const itemsRoute = await import('@/app/api/lists/[listId]/items/route');
const favoritesRoute = await import('@/app/api/favorites/route');
const smartCreateRoute = await import('@/app/api/products/smart-create/route');
const importTextRoute = await import('@/app/api/lists/import-text/route');

function jsonRequest(url: string, body: unknown) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function addItems(productId: string) {
  return itemsRoute.POST(
    jsonRequest('http://localhost/api/lists/list-b/items', { items: [{ productId }] }),
    { params: Promise.resolve({ listId: 'list-b' }) }
  );
}

function addFavorite(productId: string) {
  return favoritesRoute.POST(jsonRequest('http://localhost/api/favorites', { productId }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.env.GOOGLE_GENAI_API_KEY = 'synthetic-google-genai-key-for-tests';
  doubles.requireUser.mockResolvedValue({ session: { user: { id: 'user-b', role: 'USER' } } });
  doubles.createItem.mockImplementation(async ({ data }: { data: { productId: string } }) => ({
    id: `item-${data.productId}`,
    ...data,
  }));
  doubles.upsertFavorite.mockImplementation(
    async ({ create }: { create: { productId: string } }) => ({ id: 'fav-1', ...create })
  );
  doubles.createProduct.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'new-product',
    ...data,
  }));
});

describe('POST /api/lists/[listId]/items', () => {
  it("rejects another user's private product", async () => {
    const response = await addItems('private-a');

    expect(response.status).toBe(404);
    expect(doubles.createItem).not.toHaveBeenCalled();
  });

  it('accepts a global product and the caller own private product', async () => {
    expect((await addItems('global-1')).status).toBe(200);
    expect((await addItems('private-b')).status).toBe(200);
    expect(doubles.createItem).toHaveBeenCalledTimes(2);
  });
});

describe('POST /api/favorites', () => {
  it("rejects another user's private product", async () => {
    const response = await addFavorite('private-a');

    expect(response.status).toBe(404);
    expect(doubles.upsertFavorite).not.toHaveBeenCalled();
  });

  it('accepts a global product and the caller own private product', async () => {
    expect((await addFavorite('global-1')).status).toBe(200);
    expect((await addFavorite('private-b')).status).toBe(200);
  });
});

describe('POST /api/products/smart-create duplicate lookup', () => {
  async function smartCreate(nameRu: string, nameEn: string) {
    doubles.analyzeSmartProduct.mockResolvedValue({
      result: { nameRu, nameEn, categoryName: 'Dairy' },
      promptVersion: 'test',
      model: 'test',
    });
    const proposalResponse = await smartCreateRoute.POST(
      jsonRequest('http://localhost/api/products/smart-create', {
        productName: nameRu,
        confirmation: { name: nameRu, rejected: [] },
      })
    );
    if (proposalResponse.status !== 409) return proposalResponse;
    const { draft } = await proposalResponse.json();
    return smartCreateRoute.POST(
      jsonRequest('http://localhost/api/products/smart-create', {
        productName: nameRu,
        draft,
        confirmation: { name: nameRu, rejected: [], draft },
      })
    );
  }

  it("does not return another user's private product as an existing match", async () => {
    const response = await smartCreate('Сыр бабушки Ани', 'Grandma Anya cheese');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.exists).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('private-a');
    expect(JSON.stringify(body)).not.toContain('user-a');
    expect(doubles.createProduct).toHaveBeenCalledTimes(1);
  });

  it('still returns a visible product as an existing match', async () => {
    const response = await smartCreate('Молоко', 'Milk');
    const body = await response.json();

    expect(body.exists).toBe(true);
    expect(body.product.id).toBe('global-1');
    expect(doubles.createProduct).not.toHaveBeenCalled();
  });
});

describe('POST /api/lists/import-text', () => {
  const draft = { nameRu: 'Новый товар', nameEn: 'New product', categoryId: 'cat-1' };

  function importText(text: string, choices?: unknown[]) {
    doubles.parseShoppingListText.mockResolvedValue({
      products: [
        {
          line: 1,
          nameRu: text,
          nameEn: 'New',
          categoryName: 'Dairy',
          existingProductId: 'private-a',
        },
      ],
      invalid: [],
      promptVersion: 'test',
      model: 'test',
    });
    return importTextRoute.POST(
      jsonRequest('http://localhost/api/lists/import-text', {
        text,
        listId: 'list-b',
        requestId: newImportRequestId(),
        choices,
      })
    );
  }
  const createDraft = () =>
    importText(draft.nameRu, [
      { line: 0, draft, confirmation: { name: draft.nameRu, rejected: [], draft } },
    ]);

  it("does not add or show another user's private product, typed or named by the AI", async () => {
    const response = await importText('Сыр бабушки Ани');

    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain('private-a');
    expect(JSON.stringify(doubles.parseShoppingListText.mock.calls[0][0].catalog)).not.toContain(
      'private-a'
    );
    expect(doubles.createItem).not.toHaveBeenCalled();
    expect(doubles.createProduct).not.toHaveBeenCalled();
  });

  it("refuses another user's private product picked by id", async () => {
    const response = await importText('Что-то', [
      { line: 0, pick: { productId: 'private-a', variantId: null } },
    ]);

    expect(JSON.stringify(await response.json())).not.toContain('private-a');
    expect(doubles.createItem).not.toHaveBeenCalled();
  });

  it('creates a confirmed product as private to a regular user, like smart-create', async () => {
    await createDraft();

    expect(doubles.createProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isGlobal: false, createdById: 'user-b' }),
      })
    );
  });

  it('creates a confirmed product as global for an administrator', async () => {
    doubles.requireUser.mockResolvedValue({ session: { user: { id: 'admin-1', role: 'ADMIN' } } });

    await createDraft();

    expect(doubles.createProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isGlobal: true, createdById: 'admin-1' }),
      })
    );
  });

  it('reuses a visible product matched by name', async () => {
    await importText('Молоко');

    expect(doubles.createProduct).not.toHaveBeenCalled();
    expect(doubles.createItem).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ productId: 'global-1' }) })
    );
  });
});
