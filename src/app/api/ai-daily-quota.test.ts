// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newImportRequestId } from '@/lib/import-request';

// Paid text calls reachable by a regular user take a unit of the shared daily budget before
// the provider is called.
// The budget lives in PostgreSQL; here a fake $queryRaw stands in for the conditional upsert.

const doubles = vi.hoisted(() => ({
  requireUser: vi.fn(),
  generateEmojiImage: vi.fn(),
  processProductBatch: vi.fn(),
  parseShoppingListText: vi.fn(),
  analyzeSmartProduct: vi.fn(),
  generateAndUploadEmojiAsset: vi.fn(),
  createProduct: vi.fn(),
  budget: {
    reservations: 0,
    used: 0,
    fail: false,
    failAfter: Infinity,
    monthlyReserved: BigInt(0),
    monthlySpent: BigInt(0),
  },
}));

vi.mock('@/lib/auth-guards', () => ({
  requireUser: doubles.requireUser,
  requireAdmin: doubles.requireUser,
}));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }) };
});

vi.mock('@/lib/services/ai-products', () => ({
  parseShoppingListText: async (input: { claim?: () => Promise<void> }) => {
    await input.claim?.();
    return doubles.parseShoppingListText(input);
  },
  analyzeSmartProduct: doubles.analyzeSmartProduct,
  processProductBatch: doubles.processProductBatch,
}));

vi.mock('@/lib/services/emoji-assets', () => ({
  generateAndUploadEmojiAsset: doubles.generateAndUploadEmojiAsset,
  generateEmojiImage: doubles.generateEmojiImage,
  // The generate route stores every paid picture in the library right away.
  uploadEmojiImage: async () => ({ imageUrl: 'https://utfs.io/f/generated.webp', fileName: 'x' }),
}));

vi.mock('@/lib/services/emoji-library', () => ({
  recordEmojiLibraryItem: async () => null,
}));

// Nothing in the catalogue matches: the real search runs in the *.integration.test.ts files.
vi.mock('@/lib/services/product-search', () => ({
  searchManyProducts: async ({ terms }: { terms: string[] }) => terms.map(() => []),
  visibleProductCards: async () => new Map(),
}));

// The cleanup is covered by the import tests; here only the quota is refunded with a raw query.
vi.mock('@/lib/services/import-request-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/import-request-store')>()),
  deleteExpiredImportSteps: async () => undefined,
}));
vi.mock('@/lib/prisma', async () => ({
  prisma: {
    importRequest: (await import('@/test/fake-import-requests')).createFakeImportRequests()
      .importRequest,
    // INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING ...
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('import_requests')) return [{ steps: 0, bytes: 0, next: null }];
      if (sql.includes('ai_monthly_budgets')) {
        if (doubles.budget.fail) {
          throw new Error('relation "ai_monthly_budgets" does not exist');
        }
        if (sql.includes('INSERT INTO ai_monthly_budgets')) {
          doubles.budget.reservations += 1;
          if (doubles.budget.fail || doubles.budget.used >= doubles.budget.failAfter) {
            throw new Error('relation "ai_monthly_budgets" does not exist');
          }
          const ceiling = BigInt(values[1] as bigint | number);
          const limit = BigInt(values[values.length - 1] as bigint | number);
          if (doubles.budget.monthlySpent + doubles.budget.monthlyReserved + ceiling > limit) {
            return [];
          }
          doubles.budget.monthlyReserved += ceiling;
          return [
            {
              reservedMicroUsd: doubles.budget.monthlyReserved,
              spentMicroUsd: doubles.budget.monthlySpent,
            },
          ];
        }
        if (sql.includes('UPDATE ai_monthly_budgets')) {
          const ceiling = BigInt(values[0] as bigint | number);
          const actual = BigInt(values[1] as bigint | number);
          doubles.budget.monthlyReserved =
            doubles.budget.monthlyReserved > ceiling
              ? doubles.budget.monthlyReserved - ceiling
              : BigInt(0);
          doubles.budget.monthlySpent += actual;
          return [
            {
              reservedMicroUsd: doubles.budget.monthlyReserved,
              spentMicroUsd: doubles.budget.monthlySpent,
            },
          ];
        }
      }
      // The row lock of the list before items are written (lockOwnedList).
      if (/FROM lists/.test(sql)) return [{ id: 'list-b' }];
      if (!sql.includes('ai_usage_counters')) throw new Error('unexpected SQL');
      if (doubles.budget.fail || doubles.budget.used >= doubles.budget.failAfter) {
        throw new Error('relation "ai_usage_counters" does not exist');
      }
      const limit = values[values.length - 1] as number;
      if (doubles.budget.used >= limit) return [];
      doubles.budget.used += 1;
      return [{ count: doubles.budget.used }];
    },
    $transaction(run: (tx: unknown) => Promise<unknown>) {
      // The creation lock is not a refund: keep it away from the counted $executeRaw.
      return run({ ...this, $executeRaw: async () => 1 });
    },
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      expect(strings.join('?')).toMatch(/UPDATE ai_usage_counters/);
      expect(strings.join('?')).toMatch(/"count" > 0/);
      expect(values[0]).toBeTruthy();
      expect(values[1]).toBeInstanceOf(Date);
      doubles.budget.used = Math.max(0, doubles.budget.used - 1);
      return 1;
    }),
    list: { findUnique: async () => ({ id: 'list-b', userId: 'user-b' }) },
    category: {
      findMany: async () => [{ id: 'cat-1', name: 'Напитки', nameEn: 'Drinks', order: 1 }],
    },
    user: {
      findUnique: async () => ({ id: 'user-b', role: 'USER', createdProductsCount: 0 }),
      updateMany: async () => ({ count: 1 }),
    },
    product: {
      findFirst: async () => null,
      findMany: async () => [],
      create: doubles.createProduct,
    },
    item: {
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => data,
    },
  },
}));

vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
const importText = await import('@/app/api/lists/import-text/route');
const smartCreate = await import('@/app/api/products/smart-create/route');
const emojiGenerate = await import('@/app/api/emoji/generate/route');
const bulkImport = await import('@/app/api/products/bulk-import/route');
const { prisma } = await import('@/lib/prisma');
const { aiDailyLimit } = await import('@/lib/ai-quota');
const { GoogleTextUnavailableError } = await import('@/lib/services/text-ai-errors');
vi.unstubAllEnvs();

const post = (body: unknown, locale = 'ru') =>
  new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
    body: JSON.stringify(body),
  });

const runImport = (locale = 'ru') =>
  importText.POST(
    post({ text: 'тархун', listId: 'list-b', requestId: newImportRequestId() }, locale)
  );
// The person has seen that nothing similar exists and asked for a new product.
const runSmartCreate = (locale = 'ru') =>
  smartCreate.POST(
    post({ productName: 'Тархун', confirmation: { name: 'Тархун', rejected: [] } }, locale)
  );
const runEmojiGenerate = () => emojiGenerate.POST(post({ productName: 'Тархун' }));
const runBulkImport = (locale = 'ru') =>
  bulkImport.POST(post({ productNames: ['Тархун'] }, locale));
const asAdmin = () =>
  doubles.requireUser.mockResolvedValue({ session: { user: { id: 'admin-1', role: 'ADMIN' } } });

afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([{ result: 'PONG' }]))
  );
  doubles.analyzeSmartProduct.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  delete process.env.AI_DAILY_CALLS_PER_USER;
  delete process.env.AI_DAILY_CALLS_PER_ADMIN;
  delete process.env.AI_MONTHLY_BUDGET_USD;
  process.env.GOOGLE_GENAI_API_KEY = 'synthetic-google-genai-key-for-tests';
  doubles.budget.reservations = 0;
  doubles.budget.used = 0;
  doubles.budget.monthlyReserved = BigInt(0);
  doubles.budget.monthlySpent = BigInt(0);
  doubles.budget.fail = false;
  doubles.budget.failAfter = Infinity;
  doubles.requireUser.mockResolvedValue({ session: { user: { id: 'user-b', role: 'USER' } } });
  doubles.parseShoppingListText.mockResolvedValue({
    products: [{ line: 1, nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Drinks' }],
    invalid: [],
    promptVersion: 'v',
    model: 'm',
  });
  doubles.analyzeSmartProduct.mockResolvedValue({
    result: {
      nameRu: 'Тархун',
      nameEn: 'Tarragon soda',
      categoryName: 'Drinks',
    },
    promptVersion: 'v',
    model: 'm',
  });
  doubles.generateAndUploadEmojiAsset.mockResolvedValue({ imageUrl: 'https://utfs.io/f/x.png' });
  doubles.generateEmojiImage.mockResolvedValue({
    imageBuffer: Buffer.from('png'),
    provider: 'gemini',
    model: 'm',
    promptVersion: 'v',
    cacheKey: 'k',
  });
  doubles.processProductBatch.mockResolvedValue({
    products: [{ nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Drinks' }],
    promptVersion: 'v',
    model: 'm',
  });
  doubles.createProduct.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'new-product',
    ...data,
  }));
});

const textRoutes = [
  { name: 'import-text', run: runImport, provider: doubles.parseShoppingListText },
  { name: 'smart-create', run: runSmartCreate, provider: doubles.analyzeSmartProduct },
  { name: 'bulk-import', run: runBulkImport, provider: doubles.processProductBatch },
];

describe('daily AI budget requires Redis even when PostgreSQL is healthy', () => {
  for (const route of textRoutes) {
    it(`${route.name}: denies paid work before reservations and retries Redis`, async () => {
      asAdmin();
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
      const denied = await route.run('en');
      expect(denied.status).toBe(503);
      expect(await denied.json()).toEqual({
        error: 'We could not check your daily AI limit. Please try again later.',
      });
      expect(route.provider).not.toHaveBeenCalled();
      expect(doubles.budget).toMatchObject({ reservations: 0, used: 0 });
      expect((await route.run('en')).status).toBe(200);
      expect(route.provider).toHaveBeenCalledTimes(1);
      expect(doubles.budget.used).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledWith(
        'https://redis.invalid/pipeline',
        expect.objectContaining({ body: JSON.stringify([['PING']]), cache: 'no-store' })
      );
    });
  }

  it('refuses image generation on an HTTP 200 command error', async () => {
    asAdmin();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json([{ error: 'unavailable' }]));
    const denied = await runEmojiGenerate();
    expect(denied.status).toBe(503);
    expect(await denied.json()).toEqual({
      error: 'Не удалось проверить дневной лимит AI-запросов. Попробуйте позже.',
    });
    expect(doubles.generateEmojiImage).not.toHaveBeenCalled();
    expect(doubles.budget).toMatchObject({ reservations: 0, used: 0 });
  });
});

describe('successful logical text operations', () => {
  it('allows a 60-second route duration for all three text operations', () => {
    expect([importText.maxDuration, smartCreate.maxDuration, bulkImport.maxDuration]).toEqual([
      60, 60, 60,
    ]);
  });

  for (const route of textRoutes) {
    it.each([
      ['ru', 'Сервис распознавания сейчас перегружен, попробуйте через минуту'],
      ['en', 'The recognition service is overloaded right now. Please try again in a minute.'],
    ])(
      `${route.name}: overload is ${route.name === 'import-text' ? 'an unknown outcome (%s)' : 'a localized %s 503 with a retry hint'} and no charge`,
      async (locale, message) => {
        asAdmin();
        route.provider.mockRejectedValueOnce(new GoogleTextUnavailableError());
        const response = await route.run(locale);
        if (route.name === 'import-text') {
          // The call was started, so the outcome of its lines is unknown, now and for a repeat.
          expect(response.status).toBe(200);
          const { unresolved } = (await response.json()).results;
          expect(unresolved).toMatchObject([{ kind: 'unknown' }]);
        } else {
          expect(response.status).toBe(503);
          expect(response.headers.get('Retry-After')).toBe('60');
          expect(await response.json()).toEqual({ error: message });
        }
        expect(doubles.budget.used).toBe(0);
        expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
        expect(route.provider).toHaveBeenCalledTimes(1);
      }
    );

    it(`${route.name}: fully failed provider operation leaves no daily charge`, async () => {
      asAdmin();
      route.provider.mockRejectedValueOnce(new Error('synthetic provider failure'));
      const response = await route.run();
      // The import reports an unknown outcome for its lines instead of failing the whole request.
      expect(response.status).toBe(route.name === 'import-text' ? 200 : 500);
      expect(doubles.createProduct).not.toHaveBeenCalled();
      expect(doubles.budget.used).toBe(0);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(route.provider).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
        'synthetic provider failure'
      );
    });

    it(`${route.name}: success consumes exactly one text unit`, async () => {
      asAdmin();
      // Image reservations are separate from this logical text operation.
      if (route.name === 'smart-create') {
        doubles.analyzeSmartProduct.mockResolvedValueOnce({
          result: {
            nameRu: 'Тархун',
            nameEn: 'Soda',
            categoryName: 'Drinks',
          },
          promptVersion: 'v',
          model: 'm',
        });
      }
      const response = await route.run();
      expect(response.status).toBe(200);
      expect(doubles.budget.used).toBe(1);
      expect(route.provider).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it(`${route.name}: denied reservation never refunds`, async () => {
      process.env.AI_DAILY_CALLS_PER_USER = '0';
      process.env.AI_DAILY_CALLS_PER_ADMIN = '0';
      expect((await route.run()).status).toBe(403);
      expect(route.provider).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    // The import never writes after its AI call: the answer is only proposed.
    if (route.name === 'import-text') continue;
    it(`${route.name}: persistence failure after AI success retains the unit`, async () => {
      doubles.analyzeSmartProduct.mockResolvedValueOnce({
        result: {
          nameRu: 'Тархун',
          nameEn: 'Soda',
          categoryName: 'Drinks',
        },
        promptVersion: 'v',
        model: 'm',
      });
      doubles.createProduct.mockRejectedValueOnce(new Error('synthetic persistence failure'));
      await route.run();
      expect(doubles.budget.used).toBe(1);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  }
});

describe('daily budget of paid AI calls', () => {
  it('stops text import once the budget is used up, before the provider is called', async () => {
    process.env.AI_DAILY_CALLS_PER_USER = '2';

    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await runImport()).status);

    expect(statuses).toEqual([200, 200, 429, 429]);
    expect(doubles.parseShoppingListText).toHaveBeenCalledTimes(2);
  });

  it('stops smart-create once the budget is used up, before the provider is called', async () => {
    process.env.AI_DAILY_CALLS_PER_USER = '3';
    doubles.budget.used = 3;

    const response = await runSmartCreate();

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
  });

  it('creates without a picture when only one text unit is available', async () => {
    process.env.AI_DAILY_CALLS_PER_USER = '1';

    const response = await runSmartCreate();

    expect(response.status).toBe(200);
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
    expect(doubles.createProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ emoji: '', isCustom: false, emojiPending: true }),
      })
    );
  });

  it('finishes creation after the text reservation', async () => {
    doubles.budget.failAfter = 1;

    const response = await runSmartCreate();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ product: { id: 'new-product' } });
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
  });

  it('takes one unit for the analysis even when the image would be allowed', async () => {
    const response = await runSmartCreate();

    expect(response.status).toBe(200);
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
    expect(doubles.budget.used).toBe(1);
  });

  it('refuses the paid call when the budget cannot be checked', async () => {
    doubles.budget.fail = true;

    const importResponse = await runImport();
    const smartResponse = await runSmartCreate();

    expect([importResponse.status, smartResponse.status]).toEqual([503, 503]);
    expect(doubles.parseShoppingListText).not.toHaveBeenCalled();
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
  });
});

describe('daily budget semantics', () => {
  it('reads unset, empty and malformed values as the default and 0 as off', () => {
    const limits = (value: string | undefined) => {
      if (value === undefined) delete process.env.AI_DAILY_CALLS_PER_USER;
      else process.env.AI_DAILY_CALLS_PER_USER = value;
      return aiDailyLimit('USER');
    };

    expect([undefined, '', '  ', 'abc', '-1', '1.5', '10abc'].map(limits)).toEqual(
      Array(7).fill(30)
    );
    expect(['0', ' 5 ', '42'].map(limits)).toEqual([0, 5, 42]);
    expect(aiDailyLimit('ADMIN')).toBe(300);
  });

  it('answers 403 without a provider call when paid AI is off for the role (0)', async () => {
    process.env.AI_DAILY_CALLS_PER_USER = '0';

    const response = await runImport();

    expect(response.status).toBe(403);
    expect(doubles.parseShoppingListText).not.toHaveBeenCalled();
    expect(doubles.budget.used).toBe(0);
  });
});

describe('admin AI routes take a unit of the admin daily budget', () => {
  const adminRoutes = [
    {
      name: 'POST /api/emoji/generate',
      run: runEmojiGenerate,
      provider: doubles.generateEmojiImage,
    },
    {
      name: 'POST /api/products/bulk-import',
      run: runBulkImport,
      provider: doubles.processProductBatch,
    },
  ];

  for (const route of adminRoutes) {
    it(`${route.name}: one unit per provider call while the budget lasts`, async () => {
      asAdmin();
      process.env.AI_DAILY_CALLS_PER_ADMIN = '1';

      const statuses = [(await route.run()).status, (await route.run()).status];

      expect(statuses).toEqual([200, 429]);
      expect(route.provider).toHaveBeenCalledTimes(1);
      expect(doubles.budget.used).toBe(1);
    });

    it(`${route.name}: no provider call when the admin budget is 0`, async () => {
      asAdmin();
      process.env.AI_DAILY_CALLS_PER_ADMIN = '0';

      const response = await route.run();

      expect(response.status).toBe(403);
      expect(route.provider).not.toHaveBeenCalled();
    });

    it(`${route.name}: no provider call when the budget cannot be read`, async () => {
      asAdmin();
      doubles.budget.fail = true;

      const response = await route.run();

      expect(response.status).toBe(503);
      expect(route.provider).not.toHaveBeenCalled();
    });
  }
});
