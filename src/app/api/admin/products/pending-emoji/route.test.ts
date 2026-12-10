// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TINY_PNG_BASE64 } from '@/test/emoji-image-fixtures';

const state = vi.hoisted(() => ({
  products: [] as Record<string, unknown>[],
  redis: new Map<string, string>(),
  user: { id: 'admin-1', role: 'ADMIN' },
  listOwner: 'admin-1',
  failSave: false,
  failItem: false,
  generate: vi.fn(),
  reserve: vi.fn(),
  upload: vi.fn(),
  rateLimit: vi.fn(),
  generateText: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: (input: { config?: { responseModalities?: string[] }; contents: string }) =>
        input.config?.responseModalities?.includes('IMAGE')
          ? state.generate(input)
          : state.generateText(input),
    };
  },
}));

vi.mock('uploadthing/server', () => ({
  UTApi: class {
    uploadFiles = state.upload;
  },
}));

vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: state.user } }),
  requireAdmin: async () =>
    state.user.role === 'ADMIN'
      ? { session: { user: state.user } }
      : new Response(null, { status: 401 }),
}));

vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: state.reserve }));

vi.mock('@/lib/auth-security', async (load) => ({
  ...(await load<typeof import('@/lib/auth-security')>()),
  checkRateLimit: state.rateLimit,
}));

vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: vi.fn(),
}));

vi.mock('@/lib/prisma', () => {
  type Row = Record<string, unknown>;
  function matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, value]) => {
      if (key === 'OR') return (value as Row[]).some((clause) => matches(row, clause));
      if (key === 'AND') return (value as Row[]).every((clause) => matches(row, clause));
      if (value && typeof value === 'object' && 'in' in value) {
        return (value.in as unknown[]).includes(row[key]);
      }
      return row[key] === value;
    });
  }
  return {
    prisma: {
      user: {
        findUnique: async () => ({ ...state.user, createdProductsCount: 0 }),
        update: vi.fn(),
      },
      list: {
        findUnique: async ({ where }: { where: Row }) =>
          where.userId === state.listOwner ? { id: where.id } : null,
      },
      category: {
        findMany: async () => [{ id: 'dairy', name: 'Молочное', nameEn: 'Dairy', order: 1 }],
      },
      product: {
        findMany: async ({ where }: { where: Row }) =>
          state.products.filter((row) => matches(row, where)),
        findFirst: async ({ where }: { where: Row }) =>
          state.products.find((row) => matches(row, where)) ?? null,
        create: async ({ data }: { data: Row }) => {
          const row = { ...data, id: 'created-' + state.products.length };
          state.products.push(row);
          return row;
        },
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          if (state.failSave) throw new Error('Storage guard rejected write');
          const products = state.products.filter((row) => matches(row, where));
          products.forEach((row) => Object.assign(row, data));
          return { count: products.length };
        },
      },
      item: {
        create: async () => {
          if (state.failItem) throw new Error('List write failed');
        },
      },
      emojiLibraryItem: { upsert: async () => ({ id: 'library-1' }) },
    },
  };
});

const { POST: importText } = await import('@/app/api/lists/import-text/route');
const { POST: smartCreate } = await import('@/app/api/products/smart-create/route');
const { getActiveAiQuotaContext } = await import('@/lib/ai-quota-context');
const route = await import('./route');

const api = 'http://localhost/api/admin/products/pending-emoji';
const imageUrl = 'https://utfs.io/f/valid-generated-emoji.webp';
const model = 'gemini-3.1-flash-image';
const milk = { nameRu: 'Молоко', nameEn: 'Milk', categoryName: 'Dairy', emoji: '🥛' };
const cream = { nameRu: 'Сливки', nameEn: 'Cream', categoryName: 'Dairy', emoji: '🥛' };

function json(url: string, method: string, body: object) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
    body: JSON.stringify(body),
  });
}

const importList = () =>
  importText(
    json('http://localhost/api/lists/import-text', 'POST', {
      text: 'Молоко, сливки',
      listId: 'list-1',
    })
  );
const createSmart = () =>
  smartCreate(
    json('http://localhost/api/products/smart-create', 'POST', {
      productName: 'Сливки',
      categoryId: 'dairy',
    })
  );
const getScope = (scope?: string) => route.GET(new Request(scope ? `${api}?scope=${scope}` : api));
const generate = (scope: string, productId: string) =>
  route.POST(json(api, 'POST', { scope, productId }));
const save = (scope: string, productId: string) =>
  route.PUT(json(api, 'PUT', { scope, productId }));
const imageReservations = () =>
  state.reserve.mock.results.filter(({ value }) => value?.kind === 'image');

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.test');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
  vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
  vi.stubEnv('GOOGLE_IMAGE_MODEL', model);
  vi.stubEnv('AI_PROVIDER', 'gpt-image');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.user = { id: 'admin-1', role: 'ADMIN' };
  state.listOwner = state.user.id;
  state.failSave = false;
  state.failItem = false;
  state.products = [
    {
      id: 'existing',
      name: 'Молоко',
      nameEn: 'Milk',
      categoryId: 'dairy',
      isGlobal: true,
      emojiPending: true,
      imageUrl: null,
      createdById: state.user.id,
    },
    {
      id: 'private',
      name: 'Чужой',
      nameEn: 'Private',
      categoryId: 'dairy',
      isGlobal: false,
      emojiPending: true,
      imageUrl: null,
      createdById: 'another-user',
    },
  ];
  state.redis.clear();
  state.rateLimit.mockResolvedValue({ allowed: true });
  // Retain the budget context at the guard boundary while letting the real adapter enforce its bounds.
  state.reserve.mockImplementation(() => {
    const context = getActiveAiQuotaContext();
    return Object.assign(Promise.resolve(null), {
      kind: context?.kind,
      bounds: context?.imageBounds,
    });
  });
  state.generate.mockResolvedValue({
    candidates: [
      {
        finishReason: 'STOP',
        content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
      },
    ],
  });
  state.upload.mockResolvedValue({ data: { url: imageUrl } });
  state.generateText.mockImplementation(async ({ contents }: { contents: string }) => ({
    text: JSON.stringify(
      contents.includes('Shopping list text:')
        ? [milk, cream, cream]
        : { ...cream, needsCustomEmoji: true }
    ),
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://redis.test');
      const [command, key, value, ...args] = JSON.parse(String(init.body)) as string[];
      const redis = state.redis;
      let result: unknown;
      switch (command) {
        case 'SET':
          if ((args.includes('NX') && redis.has(key)) || (args.includes('XX') && !redis.has(key))) {
            result = null;
          } else {
            redis.set(key, value);
            result = 'OK';
          }
          break;
        case 'GET':
          result = redis.get(key) ?? null;
          break;
        case 'MGET':
          result = [key, value, ...args].filter(Boolean).map((id) => redis.get(id) ?? null);
          break;
        case 'DEL':
          result = Number(redis.delete(key));
          break;
        default:
          throw new Error('Unexpected Redis command');
      }
      return Response.json({ result });
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('pending emoji route through import and smart-create', () => {
  it('starts from only new imports and reserves and dispatches once for concurrent confirmation', async () => {
    const response = await importList();
    expect(response.status).toBe(200);
    const { results } = await response.json();
    expect(results.created.map(({ name }: { name: string }) => name)).toEqual(['Сливки']);
    expect(results.added).toHaveLength(3);
    const { scope } = results.emojiOffer;
    const id = 'created-2';
    expect(state.products.at(-1)).toMatchObject({
      id,
      emoji: '🥛',
      emojiPending: true,
      imageUrl: null,
    });
    expect((await (await importList()).json()).results).not.toHaveProperty('emojiOffer');
    for (let reload = 0; reload < 2; reload++) {
      const view = await (await getScope(scope)).json();
      expect(view.products.map((product: { id: string }) => product.id)).toEqual([id]);
      expect(view.previews).toEqual({});
    }
    expect(state.generate).not.toHaveBeenCalled();
    expect(imageReservations()).toHaveLength(0);

    const replies = await Promise.all([generate(scope, id), generate(scope, id)]);
    expect(replies.some((reply) => reply.status === 200)).toBe(true);
    expect(replies.every((reply) => reply.status === 200 || reply.status === 409)).toBe(true);
    expect((await generate(scope, id)).status).toBe(200);
    expect(state.generate).toHaveBeenCalledTimes(1);
    expect(state.generate.mock.calls[0][0]).toMatchObject({
      model,
      contents: expect.stringContaining('Сливки'),
    });
    expect(imageReservations()).toHaveLength(1);
    expect(imageReservations()[0].value.bounds).toMatchObject({ model, provider: 'gemini' });
    expect((await (await getScope(scope)).json()).previews).toEqual({ [id]: { imageUrl } });
    expect(state.products.at(-1)).toMatchObject({ emojiPending: true, imageUrl: null });
  });

  it('rejects existing, private, arbitrary and cross-user ids before rate or budget', async () => {
    const { results } = await (await importList()).json();
    const { scope } = results.emojiOffer;
    const rateCalls = state.rateLimit.mock.calls.length;
    for (const id of ['existing', 'private', 'fake'])
      expect((await generate(scope, id)).status).toBe(404);
    state.listOwner = 'admin-2';
    expect((await generate(scope, 'created-2')).status).toBe(404);
    state.user = { id: 'admin-2', role: 'ADMIN' };
    expect((await getScope(scope)).status).toBe(404);
    expect((await generate(scope, 'created-2')).status).toBe(404);
    state.user = { id: 'admin-1', role: 'USER' };
    expect((await getScope()).status).toBe(401);
    expect((await generate(scope, 'created-2')).status).toBe(401);
    expect((await save(scope, 'created-2')).status).toBe(401);
    expect(state.rateLimit).toHaveBeenCalledTimes(rateCalls);
    expect(imageReservations()).toHaveLength(0);
    expect(state.generate).not.toHaveBeenCalled();
  });

  it('keeps created products queued if the list write or image save fails and clears only after save', async () => {
    state.failItem = true;
    const { results } = await (await importList()).json();
    const { scope } = results.emojiOffer;
    const id = 'created-2';
    expect(results.added).toHaveLength(0);
    expect(results.created).toHaveLength(1);
    const queueIds = async () =>
      (await (await getScope()).json()).products.map((product: { id: string }) => product.id);
    expect(await queueIds()).toEqual(['existing', id]);
    expect((await save(scope, id)).status).toBe(409);
    expect(state.generate).not.toHaveBeenCalled();
    expect((await generate(scope, id)).status).toBe(200);
    expect(await queueIds()).toContain(id);
    state.failSave = true;
    expect((await save(scope, id)).status).toBe(500);
    expect(await queueIds()).toContain(id);
    expect(state.products.at(-1)).toMatchObject({ imageUrl: null, emojiPending: true });
    state.failSave = false;
    expect((await save(scope, id)).status).toBe(200);
    expect(await queueIds()).toEqual(['existing']);
    expect(state.products.at(-1)).toMatchObject({ imageUrl, emojiPending: false, isCustom: true });
    expect((await generate(scope, id)).status).toBe(404);
    expect(state.generate).toHaveBeenCalledTimes(1);
  });

  it('offers explicit generation for smart-create even when the text result suggests an image', async () => {
    const result = await (await createSmart()).json();
    expect(result.product).toMatchObject({ emojiPending: true, imageUrl: null, emoji: '🥛' });
    expect(state.generate).not.toHaveBeenCalled();
    expect(imageReservations()).toHaveLength(0);
    expect((await generate(result.emojiOffer.scope, result.product.id)).status).toBe(200);
    expect(state.generate).toHaveBeenCalledTimes(1);
  });

  it('leaves the attempt available after a budget refusal and does not dispatch on the refusal', async () => {
    const result = await (await createSmart()).json();
    const { scope } = result.emojiOffer;
    state.reserve.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await generate(scope, result.product.id)).status).toBe(503);
    expect(state.generate).not.toHaveBeenCalled();
    expect((await generate(scope, result.product.id)).status).toBe(200);
    expect(state.generate).toHaveBeenCalledOnce();
  });

  it('keeps an ambiguous provider failure pending and never redispatches its confirmation', async () => {
    const result = await (await createSmart()).json();
    const { scope } = result.emojiOffer;
    state.generate.mockRejectedValueOnce(new Error('synthetic lost response'));
    expect((await generate(scope, result.product.id)).status).toBe(503);
    expect((await generate(scope, result.product.id)).status).toBe(409);
    expect((await (await getScope(scope)).json()).previews).toEqual({
      [result.product.id]: { attempted: true },
    });
    expect(state.products.at(-1)).toMatchObject({ imageUrl: null, emojiPending: true });
    expect(state.generate).toHaveBeenCalledOnce();
  });

  it('reports unconfigured Gemini for explicit generation without a budget reservation or provider call', async () => {
    const { results } = await (await importList()).json();
    vi.stubEnv('GOOGLE_GENAI_API_KEY', undefined);
    const { scope } = results.emojiOffer;
    expect(await (await getScope(scope)).json()).toMatchObject({ available: false });
    expect((await generate(scope, 'created-2')).status).toBe(503);
    expect(state.generate).not.toHaveBeenCalled();
    expect(imageReservations()).toHaveLength(0);
  });
});
