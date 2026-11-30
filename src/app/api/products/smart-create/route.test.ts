// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: doubles.enforceAiQuota }));

const marker = 'synthetic-provider-marker-347';

const doubles = vi.hoisted(() => ({
  enforceAiQuota: vi.fn(),
  sdkCalls: [] as string[],
  findUnique: vi.fn(),
  updateUser: vi.fn(),
  findCategories: vi.fn(),
  findProduct: vi.fn(),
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

vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: doubles.findUnique,
      update: doubles.updateUser,
    },
    category: {
      findMany: doubles.findCategories,
    },
    product: {
      findFirst: doubles.findProduct,
      create: doubles.createProduct,
    },
  },
}));

vi.mock('@/lib/auth-guards', () => ({
  requireUser: doubles.requireUser,
  requireAdmin: doubles.requireUser,
}));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: doubles.checkRateLimit };
});

const { POST } = await import('@/app/api/products/smart-create/route');
const { EmojiProviderUnavailableError } = await import('@/lib/services/emoji-errors');

const CATEGORY = { id: 'cat-1', name: 'Молочное', nameEn: 'Dairy', order: 1 };

function smartCreateRequest(productName = 'молоко') {
  return new Request('http://localhost:3000/api/products/smart-create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ productName }),
  });
}

beforeEach(() => {
  doubles.sdkCalls.length = 0;
  for (const mock of [
    doubles.enforceAiQuota,
    doubles.findUnique,
    doubles.updateUser,
    doubles.findCategories,
    doubles.findProduct,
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
  doubles.findProduct.mockResolvedValue(null);
  doubles.analyzeSmartProduct.mockResolvedValue({
    result: {
      nameRu: 'Молоко',
      nameEn: 'Milk',
      categoryName: 'Dairy',
      emoji: '🥛',
      needsCustomEmoji: true,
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

describe('AC-7 POST /api/products/smart-create generation failure contract', () => {
  it('creates the product with a Unicode emoji and no custom image', async () => {
    const response = await POST(smartCreateRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.customEmojiGenerated).toBe(false);
    expect(body.needsCustomEmoji).toBe(true);
    expect(doubles.createProduct).toHaveBeenCalledTimes(1);
    const createArgs = doubles.createProduct.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(createArgs.data).toMatchObject({
      name: 'Молоко',
      nameEn: 'Milk',
      emoji: '🥛',
      categoryId: 'cat-1',
      isCustom: false,
      imageUrl: null,
      isGlobal: false,
      createdById: 'user-1',
    });
    expect(doubles.uploadEmojiImage).not.toHaveBeenCalled();
    expect(doubles.uploadEmojiBase64Image).not.toHaveBeenCalled();
    expect(doubles.sdkCalls).toHaveLength(0);
  });
});

describe('AGE-1667 Ya3 the legacy English column stays out of the product it returns', () => {
  it('omits it on the created product and on an existing one', async () => {
    await POST(smartCreateRequest());
    expect(doubles.createProduct.mock.calls[0]?.[0]).toMatchObject({
      omit: { imageUrlEn: true },
      include: { category: true },
    });

    doubles.findProduct.mockResolvedValue({ id: 'product-0', category: CATEGORY });
    const response = await POST(smartCreateRequest());
    expect((await response.json()).exists).toBe(true);
    expect(doubles.findProduct.mock.calls[0]?.[0]).toMatchObject({
      omit: { imageUrlEn: true },
      include: { category: true },
    });
  });
});

describe('AC-16 an unavailable provider degrades to the Unicode emoji', () => {
  for (const reason of ['missing-key', 'quota', 'auth'] as const) {
    it(`creates the product with a Unicode emoji and no upload for reason ${reason}`, async () => {
      doubles.generateAndUploadEmojiAsset.mockRejectedValue(
        new EmojiProviderUnavailableError({
          reason,
          provider: 'gemini',
          model: 'gemini-3.1-flash-lite-image',
        })
      );

      const response = await POST(smartCreateRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.customEmojiGenerated).toBe(false);
      const createArgs = doubles.createProduct.mock.calls[0]?.[0] as {
        data: Record<string, unknown>;
      };
      expect(createArgs.data).toMatchObject({ emoji: '🥛', isCustom: false, imageUrl: null });
      expect(doubles.uploadEmojiImage).not.toHaveBeenCalled();
      expect(doubles.uploadEmojiBase64Image).not.toHaveBeenCalled();
      expect(doubles.sdkCalls).toHaveLength(0);
    });
  }
});

describe('smart-create messages follow the request language', () => {
  function request(cookie: string) {
    return new Request('http://localhost:3000/api/products/smart-create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ productName: 'Молоко' }),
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
  it('queries only global and user B products and creates a private product with the generated image', async () => {
    doubles.findUnique.mockResolvedValue({ id: 'user-b', role: 'USER', createdProductsCount: 0 });
    doubles.requireUser.mockResolvedValue({ session: { user: { id: 'user-b' } } });
    doubles.findProduct.mockImplementation(async ({ where }) => {
      expect(where.AND[0]).toEqual({ OR: [{ isGlobal: true }, { createdById: 'user-b' }] });
      return null; // A matching private product owned by user A is outside this filter.
    });
    doubles.generateAndUploadEmojiAsset.mockResolvedValue({
      imageUrl: 'https://example.test/image.png',
    });
    const response = await POST(smartCreateRequest());
    expect(response.status).toBe(200);
    expect(doubles.generateAndUploadEmojiAsset).toHaveBeenCalledOnce();
    expect(doubles.createProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          createdById: 'user-b',
          isGlobal: false,
          isCustom: true,
          imageUrl: 'https://example.test/image.png',
        }),
      })
    );
    expect(doubles.updateUser).toHaveBeenCalledOnce();
  });

  it('keeps the Unicode emoji when the image call exceeds the AI quota', async () => {
    doubles.enforceAiQuota
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));

    const response = await POST(smartCreateRequest());

    expect(response.status).toBe(200);
    expect(doubles.enforceAiQuota).toHaveBeenCalledTimes(2);
    expect(doubles.generateAndUploadEmojiAsset).not.toHaveBeenCalled();
    expect(doubles.createProduct).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ emoji: '🥛', imageUrl: null, isCustom: false }),
      })
    );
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
