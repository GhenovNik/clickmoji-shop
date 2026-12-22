// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardMatch, ProductCard } from '@/lib/product-card';

vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: doubles.enforceAiQuota }));

const marker = 'synthetic-provider-marker-347';

const doubles = vi.hoisted(() => ({
  enforceAiQuota: vi.fn(),
  sdkCalls: [] as string[],
  findUnique: vi.fn(),
  updateUser: vi.fn(),
  findCategories: vi.fn(),
  findCategory: vi.fn(),
  search: vi.fn(),
  createProduct: vi.fn(),
  analyzeSmartProduct: vi.fn(),
  generateAndUploadEmojiAsset: vi.fn(),
  uploadEmojiImage: vi.fn(),
  uploadEmojiBase64Image: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUser: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateImages: async () => {
        doubles.sdkCalls.push('generateImages');
        return { generatedImages: [] };
      },
      generateContent: async () => {
        doubles.sdkCalls.push('generateContent');
        return { candidates: [] };
      },
    };
  },
}));

vi.mock('openai', () => ({
  default: class {
    images = {
      generate: async () => {
        doubles.sdkCalls.push('images.generate');
        return { data: [] };
      },
    };
  },
}));

vi.mock('uploadthing/server', () => ({
  UTApi: class {
    uploadFiles = async () => {
      doubles.sdkCalls.push('uploadFiles');
      throw new Error('upload must not run');
    };
  },
}));

vi.mock('@/lib/services/emoji-assets', () => ({
  generateEmojiImage: doubles.generateAndUploadEmojiAsset,
  generateAndUploadEmojiAsset: doubles.generateAndUploadEmojiAsset,
  uploadEmojiImage: doubles.uploadEmojiImage,
  uploadEmojiBase64Image: doubles.uploadEmojiBase64Image,
}));

vi.mock('@/lib/services/ai-products', () => ({
  analyzeSmartProduct: doubles.analyzeSmartProduct,
}));

// The search itself runs on PostgreSQL in smart-create.integration.test.ts.
vi.mock('@/lib/services/product-search', () => ({
  searchManyProducts: ({ terms, ...options }: { terms: string[] }) =>
    Promise.all(terms.map((term) => doubles.search(term, options))),
}));

vi.mock('@/lib/prisma', () => {
  const prisma = {
    user: { findUnique: doubles.findUnique, updateMany: doubles.updateUser },
    category: { findMany: doubles.findCategories, findUnique: doubles.findCategory },
    product: { create: doubles.createProduct },
    $executeRaw: async () => 1,
    $transaction: (run: (tx: unknown) => unknown) => run(prisma),
  };
  return { prisma };
});

vi.mock('@/lib/auth-guards', () => ({
  requireUser: doubles.requireUser,
  requireAdmin: doubles.requireUser,
}));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: doubles.checkRateLimit };
});

const { POST } = await import('@/app/api/products/smart-create/route');

const CATEGORY = { id: 'cat-1', name: 'Молочное', nameEn: 'Dairy', order: 1 };

const DRAFT = { nameRu: 'Молоко', nameEn: 'Milk', categoryId: 'cat-1' };

// By default the person has pressed "nothing similar, create a new one".
function smartCreateRequest(body: Record<string, unknown> = {}) {
  const productName = 'молоко';
  return new Request('http://localhost:3000/api/products/smart-create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      productName,
      confirmation: { name: productName, rejected: [] },
      ...body,
    }),
  });
}

function card(id: string, match: CardMatch, variant?: string): ProductCard {
  const names = { name: id, nameEn: id, imageUrl: null, imageTextLocale: null };
  return {
    ...names,
    id,
    localizedImages: null,
    isCustom: false,
    category: { ...CATEGORY, emoji: '🥛', isCustom: false, imageUrl: null },
    variants: [],
    match,
    matchedVariant: variant ? { ...names, id: variant, localizedImages: null } : null,
  };
}

const found = (byTerm: Record<string, ProductCard[]>) =>
  doubles.search.mockImplementation(async (term: string) => byTerm[term] ?? []);

/** Nothing was paid for, reserved or written. */
function expectNothingSpent() {
  expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
  expect(doubles.enforceAiQuota).not.toHaveBeenCalled();
  expect(doubles.checkRateLimit).not.toHaveBeenCalled();
  expectNothingCreated();
}
function expectNothingCreated() {
  expect(doubles.createProduct).not.toHaveBeenCalled();
  expect(doubles.updateUser).not.toHaveBeenCalled();
}

beforeEach(() => {
  doubles.sdkCalls.length = 0;
  for (const mock of [
    doubles.enforceAiQuota,
    doubles.findUnique,
    doubles.updateUser,
    doubles.findCategories,
    doubles.findCategory,
    doubles.search,
    doubles.createProduct,
    doubles.analyzeSmartProduct,
    doubles.generateAndUploadEmojiAsset,
    doubles.uploadEmojiImage,
    doubles.uploadEmojiBase64Image,
    doubles.checkRateLimit,
    doubles.requireUser,
  ]) {
    mock.mockReset();
  }

  doubles.enforceAiQuota.mockResolvedValue(null);
  process.env.GOOGLE_GENAI_API_KEY = 'synthetic-google-genai-key-for-tests';
  process.env.AI_PROVIDER = undefined;
  delete process.env.AI_PROVIDER;

  doubles.requireUser.mockResolvedValue({ session: { user: { id: 'user-1', email: 'u@e.test' } } });
  doubles.findUnique.mockResolvedValue({ id: 'user-1', role: 'USER', createdProductsCount: 0 });
  doubles.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 19, resetAt: 0 });
  doubles.findCategories.mockResolvedValue([CATEGORY]);
  doubles.findCategory.mockResolvedValue({ id: 'cat-1' });
  doubles.search.mockResolvedValue([]);
  doubles.updateUser.mockResolvedValue({ count: 1 });
  doubles.analyzeSmartProduct.mockResolvedValue({
    result: {
      nameRu: 'Молоко',
      nameEn: 'Milk',
      categoryName: 'Dairy',
      // A model that still answers with an emoji is ignored.
      emoji: '🥛',
    },
    promptVersion: 'ai-products-v1',
    model: 'gemini-3.1-flash',
  });
  doubles.createProduct.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'product-1',
    ...data,
    category: CATEGORY,
  }));
  doubles.generateAndUploadEmojiAsset.mockRejectedValue(new Error(marker));
  doubles.uploadEmojiImage.mockRejectedValue(new Error('upload must not run'));
  doubles.uploadEmojiBase64Image.mockRejectedValue(new Error('upload must not run'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.GOOGLE_GENAI_API_KEY;
});

describe('POST /api/products/smart-create after a confirmation', () => {
  it('logs the Gemini deadline rejection without exposing request or provider details', async () => {
    const message = 'Manually set deadline 8s is too short. Minimum allowed deadline is 10s.';
    const error = { code: 400, status: 'INVALID_ARGUMENT', message, details: [marker] };
    doubles.analyzeSmartProduct.mockRejectedValueOnce(new Error(JSON.stringify({ error })));

    const response = await POST(smartCreateRequest());

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(message);
    expect(console.error).toHaveBeenCalledWith('Error in smart product creation:', {
      code: '400',
      status: 'INVALID_ARGUMENT',
      message,
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(marker);
  });

  it('AC-1: returns 409 PRODUCT_CONFIRMATION_REQUIRED with a draft and never creates without a draft', async () => {
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: {
        nameRu: 'Комб',
        nameEn: 'Kombucha',
        categoryName: 'Dairy',
      },
      promptVersion: 'ai-products-v1',
      model: 'gemini-3.1-flash',
    });
    const response = await POST(
      smartCreateRequest({
        productName: 'Комб',
        confirmation: { name: 'Комб', rejected: [] },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      cards: [],
      canReject: false,
      draft: { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'cat-1' },
    });
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expectNothingCreated();
  });

  it('AC-9: returns 409 PRODUCT_CONFIRMATION_REQUIRED with names and no category when AI names no existing category', async () => {
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: {
        nameRu: 'Комб',
        nameEn: 'Kombucha',
        categoryName: 'Unknown category',
      },
      promptVersion: 'ai-products-v1',
      model: 'gemini-3.1-flash',
    });
    const response = await POST(
      smartCreateRequest({
        productName: 'Комб',
        confirmation: { name: 'Комб', rejected: [] },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      cards: [],
      canReject: false,
      draft: { nameRu: 'Комб', nameEn: 'Kombucha' },
    });
    expect(body.draft).not.toHaveProperty('categoryId');
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expectNothingCreated();

    // Creation still requires a valid existing categoryId (readDraft stays strict).
    const invalidConfirm = await POST(
      smartCreateRequest({
        productName: 'Комб',
        draft: body.draft,
        confirmation: { name: 'Комб', rejected: [], draft: body.draft },
      })
    );
    expect(invalidConfirm.status).toBe(400);
    expectNothingCreated();
  });

  it('AC-9: still returns an exact existing match when AI names no existing category', async () => {
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: {
        nameRu: 'Молоко',
        nameEn: 'Milk',
        categoryName: 'Unknown category',
      },
      promptVersion: 'ai-products-v1',
      model: 'gemini-3.1-flash',
    });
    found({ Молоко: [card('milk', 'exact')], Milk: [card('milk', 'exact')] });
    const response = await POST(
      smartCreateRequest({
        productName: 'молочко',
        confirmation: { name: 'молочко', rejected: [] },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      code: 'PRODUCT_CHOICE_REQUIRED',
      canReject: false,
      cards: [{ id: 'milk' }],
      draft: { nameRu: 'Молоко', nameEn: 'Milk' },
    });
    expect(body.draft).not.toHaveProperty('categoryId');
    expectNothingCreated();
  });

  it('AC-9: keeps 400 error when the catalogue has no categories at all', async () => {
    doubles.findCategories.mockResolvedValue([]);
    const response = await POST(
      smartCreateRequest({
        productName: 'Комб',
        confirmation: { name: 'Комб', rejected: [] },
      })
    );
    expect(response.status).toBe(400);
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
    expect(doubles.enforceAiQuota).not.toHaveBeenCalled();
    expectNothingCreated();
  });

  it('AC-2: creates exactly one product with the confirmed draft when draft and confirmation match', async () => {
    const draft = { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'cat-1' };
    const response = await POST(
      smartCreateRequest({
        productName: 'Комб',
        draft,
        confirmation: { name: 'Комб', rejected: [], draft },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(doubles.createProduct).toHaveBeenCalledTimes(1);
    expect(doubles.createProduct.mock.calls[0][0]).toMatchObject({
      data: {
        name: 'Комб',
        nameEn: 'Kombucha',
        categoryId: 'cat-1',
        emoji: '',
        emojiPending: true,
        isGlobal: false,
        createdById: 'user-1',
      },
    });
    expect(body.product).toMatchObject({ name: 'Комб', nameEn: 'Kombucha', categoryId: 'cat-1' });
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
  });

  it('rule 7: proposes a draft without writing, then creates a private product without a Unicode emoji on confirm', async () => {
    const proposalResponse = await POST(smartCreateRequest());
    const proposal = await proposalResponse.json();

    expect(proposalResponse.status).toBe(409);
    expect(proposal).toMatchObject({
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      cards: [],
      canReject: false,
      draft: DRAFT,
    });
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expectNothingCreated();

    const response = await POST(
      smartCreateRequest({
        draft: proposal.draft,
        confirmation: { name: 'молоко', rejected: [], draft: proposal.draft },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty('aiSuggestion');
    expect(body.emojiOffer).toEqual({ scope: null, available: false, reason: 'scope' });
    expect(doubles.createProduct).toHaveBeenCalledTimes(1);
    expect(doubles.createProduct.mock.calls[0][0]).toMatchObject({
      data: {
        name: 'Молоко',
        nameEn: 'Milk',
        emoji: '',
        categoryId: 'cat-1',
        isCustom: false,
        imageUrl: null,
        emojiPending: true,
        isGlobal: false,
        createdById: 'user-1',
      },
      omit: { emoji: true, imageUrlEn: true },
    });
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
    expect(doubles.sdkCalls).toHaveLength(0);
  });

  it('rule 9: creates from the confirmed draft without an AI call', async () => {
    const confirmation = { name: 'молоко', rejected: ['oat'], draft: DRAFT };
    found({ Milk: [card('oat', 'words')] });
    const response = await POST(smartCreateRequest({ draft: DRAFT, confirmation }));
    expect(response.status).toBe(200);
    expect(doubles.createProduct).toHaveBeenCalledTimes(1);
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
    expect(doubles.checkRateLimit).not.toHaveBeenCalled();
  });

  it.each([
    ['no draft name', { ...DRAFT, nameRu: ' ' }, 400],
    ['a draft name over the limit', { ...DRAFT, nameEn: 'a'.repeat(121) }, 400],
    ['a malformed category', { ...DRAFT, categoryId: '../x' }, 400],
    ['a list instead of a draft', [], 400],
  ])('rejects a draft with %s', async (_name, draft, status) => {
    const confirmation = { name: 'молоко', rejected: [], draft };
    const response = await POST(smartCreateRequest({ draft, confirmation }));
    expect(response.status).toBe(status);
    expectNothingSpent();
  });

  it('accepts draft names of exactly the maximum length', async () => {
    const draft = { ...DRAFT, nameEn: 'a'.repeat(120) };
    const confirmation = { name: 'молоко', rejected: [], draft };
    expect((await POST(smartCreateRequest({ draft, confirmation }))).status).toBe(200);
  });

  it('rejects a draft of a category that no longer exists', async () => {
    doubles.findCategory.mockResolvedValue(null);
    const confirmation = { name: 'молоко', rejected: [], draft: DRAFT };
    const response = await POST(smartCreateRequest({ draft: DRAFT, confirmation }));
    expect(response.status).toBe(400);
    expectNothingSpent();
  });
});

describe('FR-6: what stops a creation', () => {
  it('1: a failed search is an error, not an empty result', async () => {
    doubles.search.mockRejectedValue(new Error('connection lost'));
    const response = await POST(smartCreateRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'PRODUCT_SEARCH_FAILED' });
    expectNothingSpent();
  });

  it('2: returns the only exact card, with its variant, without an AI call', async () => {
    const exact = card('apple', 'exact', 'honeycrisp');
    found({ молоко: [exact, card('other', 'words')] });
    const response = await POST(smartCreateRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ exists: true, product: exact });
    expectNothingSpent();
  });

  it('3: two exact cards and a fuzzy one are a choice between the exact ones', async () => {
    found({ молоко: [card('a', 'exact'), card('b', 'exact'), card('c', 'fuzzy')] });
    const confirmation = { name: 'молоко', rejected: ['a', 'b', 'c'] };
    const response = await POST(smartCreateRequest({ confirmation }));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ code: 'PRODUCT_CHOICE_REQUIRED', canReject: false });
    expect(body.error).toEqual(expect.any(String));
    expect(body.cards.map(({ id }: { id: string }) => id)).toEqual(['a', 'b']);
    expectNothingSpent();
  });

  it('4: a product the AI renamed into an existing one is a choice with the draft', async () => {
    found({ Молоко: [card('milk', 'exact')], Milk: [card('milk', 'exact')] });
    const response = await POST(
      smartCreateRequest({
        productName: 'молочко',
        confirmation: { name: 'молочко', rejected: [] },
      })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'PRODUCT_CHOICE_REQUIRED',
      canReject: false,
      cards: [{ id: 'milk' }],
      draft: DRAFT,
    });
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expectNothingCreated();
  });

  it('5: shows a similar card, accepts its rejection, and asks again about AI names', async () => {
    found({ молоко: [card('oat', 'words')], Milk: [card('almond', 'words')] });
    const unconfirmed = await POST(smartCreateRequest({ confirmation: undefined }));
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({
      code: 'PRODUCT_CHOICE_REQUIRED',
      canReject: true,
      cards: [{ id: 'oat' }],
    });
    expectNothingSpent();

    const confirmation = { name: 'молоко', rejected: ['oat'] };
    const renamed = await POST(smartCreateRequest({ confirmation }));
    expect(renamed.status).toBe(409);
    const body = await renamed.json();
    expect(body).toMatchObject({ canReject: true, draft: DRAFT });
    expect(body.cards.map(({ id }: { id: string }) => id)).toEqual(['almond', 'oat']);
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expectNothingCreated();
  });

  it('5: an empty rejection does not cover a card that appeared after it', async () => {
    found({ молоко: [card('new', 'fuzzy')] });
    const response = await POST(smartCreateRequest());
    expect(response.status).toBe(409);
    expectNothingSpent();
  });

  it.each([
    ['no confirmation', undefined],
    ['a confirmation of the former name', { name: 'кефир', rejected: [] }],
    ['a malformed confirmation', { name: 'молоко', rejected: 'all' }],
    ['a confirmation with a foreign id type', { name: 'молоко', rejected: [1] }],
  ])('6: asks to confirm an unknown name with %s', async (_name, confirmation) => {
    const response = await POST(smartCreateRequest({ confirmation }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      cards: [],
    });
    expectNothingSpent();
  });

  it('8: a draft with a confirmation given before it is not created', async () => {
    const response = await POST(smartCreateRequest({ draft: DRAFT }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      draft: DRAFT,
    });
    expectNothingSpent();
  });

  it('searches again before the write: a product created meanwhile is returned', async () => {
    const created = card('milk', 'exact');
    doubles.search.mockResolvedValueOnce([]).mockImplementation(async () => [created]);
    const response = await POST(smartCreateRequest());
    expect(await response.json()).toMatchObject({ exists: true, product: { id: 'milk' } });
    expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
    expectNothingCreated();
  });
});

describe('smart-create messages follow the request language', () => {
  function request(cookie: string) {
    return new Request('http://localhost:3000/api/products/smart-create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        productName: 'Молоко',
        confirmation: { name: 'Молоко', rejected: [] },
      }),
    });
  }

  it.each([
    ['NEXT_LOCALE=ru', 'ИИ не настроен. Обратитесь к администратору.'],
    ['NEXT_LOCALE=en', 'AI is not configured. Please contact the administrator.'],
  ])('reports a missing AI key in the interface language (%s)', async (cookie, message) => {
    delete process.env.GOOGLE_GENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    const response = await POST(request(cookie));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: message });
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
  });

  it.each([
    ['NEXT_LOCALE=ru', 'Не удалось создать товар'],
    ['NEXT_LOCALE=en', 'Could not create the product'],
  ])('reports a general failure in the interface language (%s)', async (cookie, message) => {
    doubles.findCategories.mockRejectedValue(new Error('database down'));

    const response = await POST(request(cookie));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: message });
  });
});

describe('visibility and generation limits', () => {
  it('searches with the rights of the account and takes one unit for the text only', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'user-b', role: 'USER', createdProductsCount: 0 });
    const proposalResponse = await POST(smartCreateRequest());
    const proposal = await proposalResponse.json();
    expect(proposalResponse.status).toBe(409);
    expect(proposal).toMatchObject({ code: 'PRODUCT_CONFIRMATION_REQUIRED', draft: DRAFT });
    for (const [, options] of doubles.search.mock.calls) {
      expect(options).toMatchObject({ userId: 'user-b' });
    }
    expect(doubles.enforceAiQuota).toHaveBeenCalledTimes(1);
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
    expectNothingCreated();

    const response = await POST(
      smartCreateRequest({
        draft: proposal.draft,
        confirmation: { name: 'молоко', rejected: [], draft: proposal.draft },
      })
    );
    expect(response.status).toBe(200);
    expect(doubles.enforceAiQuota).toHaveBeenCalledTimes(1);
    expect(doubles.updateUser).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'user-b', createdProductsCount: { lt: 10 } },
      data: { createdProductsCount: { increment: 1 } },
    });
  });

  it('still returns an existing card to a user at the creation limit', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'user-1', role: 'USER', createdProductsCount: 10 });
    found({ молоко: [card('milk', 'exact')] });
    expect((await POST(smartCreateRequest())).status).toBe(200);
    expectNothingSpent();
  });

  it('writes nothing when a concurrent request took the last creation', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'user-1', role: 'USER', createdProductsCount: 9 });
    doubles.updateUser.mockResolvedValue({ count: 0 });
    const response = await POST(
      smartCreateRequest({
        draft: DRAFT,
        confirmation: { name: 'молоко', rejected: [], draft: DRAFT },
      })
    );
    expect(response.status).toBe(403);
    expect(doubles.createProduct).not.toHaveBeenCalled();
  });

  it('creates a shared product for an administrator and leaves the counter alone', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'admin', role: 'ADMIN', createdProductsCount: 99 });
    expect(
      (
        await POST(
          smartCreateRequest({
            draft: DRAFT,
            confirmation: { name: 'молоко', rejected: [], draft: DRAFT },
          })
        )
      ).status
    ).toBe(200);
    expect(doubles.createProduct.mock.calls[0][0].data).toMatchObject({ isGlobal: true });
    expect(doubles.updateUser).not.toHaveBeenCalled();
  });

  it('refuses a guest before searching', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'g', role: 'USER', isGuest: true });
    expect((await POST(smartCreateRequest())).status).toBe(403);
    expect(doubles.search).not.toHaveBeenCalled();
    expectNothingSpent();
  });

  it('blocks a non-admin at the product generation limit before any generation or write', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'user-1', role: 'USER', createdProductsCount: 10 });
    const response = await POST(smartCreateRequest());
    expect(response.status).toBe(403);
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
    expect(doubles.createProduct).not.toHaveBeenCalled();
    expect(doubles.updateUser).not.toHaveBeenCalled();
  });
});
