// @vitest-environment node
import { answerVisibleCards } from '@/test/fake-visible-cards';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from 'google-auth-library';
import { newImportRequestId } from '@/lib/import-request';
import type { ProductCard } from '@/lib/product-card';
import { REFUSED_PNG, TINY_PNG_BASE64 } from '@/test/emoji-image-fixtures';

const state = vi.hoisted(() => ({
  products: [] as Record<string, unknown>[],
  redis: new Map<string, string>(),
  user: { id: 'admin-1', role: 'ADMIN' } as { id: string; role: string; isGuest?: boolean },
  listOwner: 'admin-1',
  failSave: false,
  failItem: false,
  generate: vi.fn(),
  take: vi.fn(),
  end: vi.fn(),
  upload: vi.fn(),
  rateLimit: vi.fn(),
  generateText: vi.fn(),
  library: vi.fn(),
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

// The account of the call is covered by src/lib/image-ai-call.integration.test.ts.
vi.mock('@/lib/ai-quota', async (load) => ({
  ...(await load<typeof import('@/lib/ai-quota')>()),
  enforceAiQuota: async () => null,
}));
vi.mock('@/lib/image-ai-account', async () => ({
  ...(await import('@/test/fake-image-account')).openImageAccount,
  takeImageCall: state.take,
  endImageCall: state.end,
}));

vi.mock('@/lib/auth-security', async (load) => ({
  ...(await load<typeof import('@/lib/auth-security')>()),
  checkRateLimit: state.rateLimit,
}));

vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: vi.fn(),
}));

// Exact names only: the real search runs in product-search.integration.test.ts.
vi.mock('@/lib/services/product-search', () => ({
  visibleProductCards: async () => new Map(),
  searchManyProducts: async ({ terms, userId }: { terms: string[]; userId: string }) =>
    terms.map((term) =>
      state.products
        .filter(({ isGlobal, createdById }) => isGlobal || createdById === userId)
        .filter((row) => [row.name, row.nameEn].includes(term))
        .map(
          (row) =>
            ({
              ...row,
              category: { name: 'Молочное', nameEn: 'Dairy' },
              variants: [],
              match: 'exact',
              matchedVariant: null,
            }) as unknown as ProductCard
        )
    ),
}));

vi.mock('@/lib/prisma', async () => {
  const { createFakeImportRequests } = await import('@/test/fake-import-requests');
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
      importRequest: createFakeImportRequests().importRequest,
      user: {
        findUnique: async () => ({ ...state.user, createdProductsCount: 0 }),
        updateMany: async () => ({ count: 1 }),
      },
      list: {
        findUnique: async ({ where }: { where: Row }) =>
          where.userId === state.listOwner ? { id: where.id } : null,
      },
      // The locked list, and no stored import steps.
      $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) =>
        answerVisibleCards(query, values, state.products as { id: string }[], []) ?? [
          { id: 'list-1', steps: 0, bytes: 0 },
        ],
      $executeRaw: async () => 1,
      async $transaction(run: (tx: unknown) => Promise<unknown>) {
        const before = [...state.products];
        try {
          return await run(this);
        } catch (error) {
          state.products = before;
          throw error;
        }
      },
      category: {
        findUnique: async () => ({ id: 'dairy' }),
        findMany: async () => [{ id: 'dairy', name: 'Молочное', nameEn: 'Dairy', order: 1 }],
      },
      product: {
        findMany: async ({ where }: { where: Row }) =>
          state.products.filter((row) => matches(row, where)),
        findFirst: async ({ where }: { where: Row }) =>
          state.products.find((row) => matches(row, where)) ?? null,
        create: async ({ data }: { data: Row }) => {
          const row = { id: 'created-' + state.products.length, ...data };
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
        findMany: async () => [],
        create: async () => {
          if (state.failItem) throw new Error('List write failed');
        },
      },
      emojiLibraryItem: { upsert: state.library },
    },
  };
});

const { POST: importText } = await import('@/app/api/lists/import-text/route');
const { POST: smartCreate } = await import('@/app/api/products/smart-create/route');
const { prisma } = await import('@/lib/prisma');
const { ledgerImageAccount, openImageAccount } = await import('@/test/fake-image-account');
const { estimateEmojiPromptTokens, resolveImagePricingConfig } = await import('@/lib/ai-pricing');
const route = await import('./route');

const api = 'http://localhost/api/admin/products/pending-emoji';
const imageUrl = 'https://3kv5vvupx6.ufs.sh/f/valid-generated-emoji.webp';
const model = 'gemini-3.1-flash-image';
const draft = { nameRu: 'Сливки', nameEn: 'Cream', categoryId: 'dairy' };
const confirmation = { name: 'Сливки', rejected: [], draft };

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
      text: 'Молоко\nСливки',
      listId: 'list-1',
      requestId: newImportRequestId(),
      choices: [{ line: 1, draft, confirmation }],
    })
  );
const createSmart = async () => {
  const proposalResponse = await smartCreate(
    json('http://localhost/api/products/smart-create', 'POST', {
      productName: 'Сливки',
      categoryId: 'dairy',
      confirmation: { name: 'Сливки', rejected: [] },
    })
  );
  if (proposalResponse.status !== 409) return proposalResponse;
  const { draft: proposedDraft } = await proposalResponse.json();
  return smartCreate(
    json('http://localhost/api/products/smart-create', 'POST', {
      productName: 'Сливки',
      categoryId: 'dairy',
      draft: proposedDraft,
      confirmation: { name: 'Сливки', rejected: [], draft: proposedDraft },
    })
  );
};
const getScope = (scope?: string) => route.GET(new Request(scope ? `${api}?scope=${scope}` : api));
const generate = (scope: string, productId: string) =>
  route.POST(json(api, 'POST', { scope, productId }));
const save = (scope: string, productId: string) =>
  route.PUT(json(api, 'PUT', { scope, productId }));
const imageReservations = () => state.take.mock.calls.map(([call]) => call);
const reservationOf = (model: string) =>
  resolveImagePricingConfig({
    provider: 'gemini',
    model,
    maxPromptTokens: estimateEmojiPromptTokens('Сливки'),
  }).ceilingMicroUsd;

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
  state.library.mockResolvedValue({ id: 'library-1' });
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
  state.take.mockImplementation(openImageAccount.takeImageCall);
  state.end.mockImplementation(openImageAccount.endImageCall);
  state.generate.mockResolvedValue({
    candidates: [
      {
        finishReason: 'STOP',
        content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
      },
    ],
  });
  state.upload.mockResolvedValue({ data: { ufsUrl: imageUrl } });
  state.generateText.mockResolvedValue({
    text: JSON.stringify({ ...draft, categoryName: 'Dairy', emoji: '🥛', needsCustomEmoji: true }),
  });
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
  it('uses the same Vertex input estimate with the prepared pending image client', async () => {
    const { product, emojiOffer } = await (await createSmart()).json();
    vi.stubEnv('GOOGLE_AI_ACCESS', 'vertex-adc');
    vi.stubEnv('GCP_PROJECT_ID', 'synthetic-project');
    const login = vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockResolvedValue('synthetic');
    const redisFetch = fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === 'https://vertex.invalid'
        ? Promise.resolve(new Response(null, { status: 200 }))
        : redisFetch(input, init)
    );
    state.generate.mockImplementation(async ({ config }) => {
      await config.httpOptions.fetch('https://vertex.invalid');
      return { promptFeedback: { blockReason: 'SAFETY' } };
    });
    expect((await generate(emojiOffer.scope, product.id)).status).toBe(503);
    expect(login).toHaveBeenCalledOnce();
    expect(state.generate).toHaveBeenCalledOnce();
    const pricing = resolveImagePricingConfig({
      provider: 'gemini',
      model,
      maxPromptTokens: estimateEmojiPromptTokens(product.name),
    });
    expect(state.end).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ state: 'settled', costMicroUsd: pricing.inputCeilingMicroUsd })
    );
  });

  it.each(['ADMIN', 'USER'])(
    'leaves the %s attempt free when Vertex login is refused',
    async (role) => {
      state.user.role = role;
      const { product, emojiOffer } = await (await createSmart()).json();
      vi.stubEnv('GOOGLE_AI_ACCESS', 'vertex-adc');
      vi.stubEnv('GCP_PROJECT_ID', 'synthetic-project');
      const login = vi
        .spyOn(GoogleAuth.prototype, 'getAccessToken')
        .mockRejectedValue(new Error('synthetic'));
      const response = await generate(emojiOffer.scope, product.id);
      expect(response.status).toBe(503);
      expect(login).toHaveBeenCalledOnce();
      expect(state.redis.has(`pending-emoji:attempt:${product.id}`)).toBe(false);
      expect(state.generate).not.toHaveBeenCalled();
      const { pendingEmojiFailure } = await import('@/lib/services/pending-emoji-request');
      const expected = pendingEmojiFailure(json(api, 'POST', {}), 'unavailable', 503);
      expect(await response.json()).toEqual(await expected.json());
      vi.stubEnv('GOOGLE_AI_ACCESS', 'api-key');
      expect((await generate(emojiOffer.scope, product.id)).status).toBe(200);
    }
  );

  it('normalizes a preview on SET and a legacy Redis value on save without generating', async () => {
    const { storeEmojiPreview } = await import('@/lib/services/pending-emoji');
    const { results } = await (await importList()).json();
    const id = results.created[0].id;
    const key = `pending-emoji:attempt:${id}`;
    const old = 'https://utfs.io/f/valid-generated-emoji.webp';
    state.redis.set(key, 'claimed');
    await storeEmojiPreview(id, old);
    expect(state.redis.get(key)).toBe(imageUrl);
    state.redis.set(key, old);
    const response = await save(results.emojiOffer.scope, id);
    expect(response.status).toBe(200);
    expect(state.products.at(-1)).toMatchObject({ imageUrl });
    expect(await response.json()).toEqual({ imageUrl });
    expect(state.generate).not.toHaveBeenCalled();
  });

  it('starts from only new imports and reserves and dispatches once for concurrent confirmation', async () => {
    const response = await importList();
    expect(response.status).toBe(200);
    const { results } = await response.json();
    expect(results.created.map(({ name }: { name: string }) => name)).toEqual(['Сливки']);
    expect(results.added).toHaveLength(2);
    const { scope } = results.emojiOffer;
    const id = results.created[0].id;
    expect(state.products.at(-1)).toMatchObject({
      id,
      emoji: '',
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
    expect(imageReservations()[0].reservedMicroUsd).toBe(reservationOf(model));
    expect((await (await getScope(scope)).json()).previews).toEqual({ [id]: { imageUrl } });
    expect(state.products.at(-1)).toMatchObject({ emojiPending: true, imageUrl: null });
  });

  it('reserves Nano Banana 3 for branded previews and leaves the product unchanged', async () => {
    const { results } = await (await importList()).json();
    const productId = results.created[0].id;
    const response = await route.POST(
      json(api, 'POST', { scope: results.emojiOffer.scope, productId, branded: true })
    );
    expect(response.status).toBe(200);
    expect(state.generate).toHaveBeenCalledTimes(1);
    expect(state.generate.mock.calls[0][0].model).toBe('gemini-nano-banana-3');
    expect(imageReservations()[0].reservedMicroUsd).toBe(reservationOf('gemini-nano-banana-3'));
    expect(state.products.at(-1)).toMatchObject({ emojiPending: true, imageUrl: null });
  });

  it('rejects existing, private, arbitrary and cross-user ids before rate or budget', async () => {
    const { results } = await (await importList()).json();
    const { scope } = results.emojiOffer;
    const { id: created } = results.created[0];
    const rateCalls = state.rateLimit.mock.calls.length;
    for (const id of ['existing', 'private', 'fake'])
      expect((await generate(scope, id)).status).toBe(404);
    state.listOwner = 'admin-2';
    expect((await generate(scope, created)).status).toBe(404);
    for (const role of ['ADMIN', 'USER']) {
      state.user = { id: 'other-user', role };
      expect((await getScope(scope)).status).toBe(role === 'ADMIN' ? 404 : 401);
      expect((await generate(scope, created)).status).toBe(404);
      expect((await save(scope, created)).status).toBe(404);
    }
    expect(state.rateLimit).toHaveBeenCalledTimes(rateCalls);
    expect(imageReservations()).toHaveLength(0);
    expect(state.generate).not.toHaveBeenCalled();
  });

  it('offers nothing after a failed list write and clears the queue only after the image is saved', async () => {
    state.failItem = true;
    expect((await importList()).status).toBe(500);
    expect(state.products).toHaveLength(2);
    state.failItem = false;
    const { results } = await (await importList()).json();
    const { scope } = results.emojiOffer;
    const id = results.created[0].id;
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

  it('offers explicit generation for smart-create and ignores an emoji in the text result', async () => {
    const result = await (await createSmart()).json();
    expect(result.product).toMatchObject({ emojiPending: true, imageUrl: null });
    expect(state.products.at(-1)).toMatchObject({ emoji: '' });
    expect(state.generate).not.toHaveBeenCalled();
    expect(imageReservations()).toHaveLength(0);
    expect((await generate(result.emojiOffer.scope, result.product.id)).status).toBe(200);
    expect(state.generate).toHaveBeenCalledTimes(1);
  });

  it('leaves the attempt available after a budget refusal and does not dispatch on the refusal', async () => {
    const result = await (await createSmart()).json();
    const { scope } = result.emojiOffer;
    state.take.mockResolvedValueOnce({ taken: false, reason: 'busy' });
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

  it.each(REFUSED_PNG)('charges once but does not upload a PNG with %s', async (_, bytes) => {
    const result = await (await createSmart()).json();
    const { scope } = result.emojiOffer;
    const { id } = result.product;
    // The month and the daily unit are counted here in a minimal ledger.
    const account = ledgerImageAccount();
    state.take.mockImplementation(account.takeImageCall);
    state.end.mockImplementation(account.endImageCall);
    const ledger = { daily: 0, reserved: 0, spent: 0 };
    const refund = vi.spyOn(prisma, '$executeRaw');
    vi.spyOn(prisma, '$queryRaw').mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO ai_monthly_budgets')) ledger.reserved += Number(values[1]);
      else if (sql.includes('UPDATE ai_monthly_budgets')) {
        ledger.reserved -= Number(values[0]);
        ledger.spent += Number(values[1]);
      } else if (sql.includes('INSERT INTO ai_usage_counters')) ledger.daily += 1;
      else throw new Error(`Unexpected SQL: ${sql}`);
      return Promise.resolve([
        { count: ledger.daily, reservedMicroUsd: ledger.reserved, spentMicroUsd: ledger.spent },
      ]);
    }) as unknown as typeof prisma.$queryRaw);
    const inlineData = { mimeType: 'image/png', data: bytes.toString('base64') };
    state.generate.mockResolvedValue({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData }] } }],
      usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 1120, totalTokenCount: 1200 },
    });

    expect((await generate(scope, id)).status).toBe(503);
    expect(console.error).toHaveBeenCalledWith('Pending emoji operation failed:', {
      errorClass: 'invalid-png',
    });
    expect((await generate(scope, id)).status).toBe(409);
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.upload).not.toHaveBeenCalled();
    expect(ledger).toEqual({ daily: 1, reserved: 0, spent: 80 * 0.5 + 1120 * 60 });
    expect(refund).not.toHaveBeenCalled();
    expect(state.products.at(-1)).toMatchObject({ imageUrl: null, emojiPending: true });
  });

  it('reports unconfigured Gemini for explicit generation without a budget reservation or provider call', async () => {
    const { results } = await (await importList()).json();
    vi.stubEnv('GOOGLE_GENAI_API_KEY', undefined);
    const { scope } = results.emojiOffer;
    expect(await (await getScope(scope)).json()).toMatchObject({ available: false });
    expect((await generate(scope, results.created[0].id)).status).toBe(503);
    expect(state.generate).not.toHaveBeenCalled();
    expect(imageReservations()).toHaveLength(0);
  });

  describe('a regular user', () => {
    beforeEach(() => {
      state.user = { id: 'user-1', role: 'USER' };
      state.listOwner = 'user-1';
    });

    it('makes and saves one picture for an own product, with no call before the press', async () => {
      const result = await (await createSmart()).json();
      const { scope } = result.emojiOffer;
      const { id } = result.product;
      expect(state.products.at(-1)).toMatchObject({ isGlobal: false, createdById: 'user-1' });
      expect(state.generate).not.toHaveBeenCalled();
      expect(imageReservations()).toHaveLength(0);

      expect((await save(scope, id)).status).toBe(409);
      const replies = await Promise.all([generate(scope, id), generate(scope, id)]);
      expect(replies.map(({ status }) => status)).toContain(200);
      expect(state.generate).toHaveBeenCalledTimes(1);
      expect(imageReservations()).toHaveLength(1);
      expect(state.rateLimit).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'ai:emoji-generate:user-1' })
      );
      expect((await save(scope, id)).status).toBe(200);
      expect(state.products.at(-1)).toMatchObject({ imageUrl, emojiPending: false });
      // The shared library would show the private name to administrators.
      expect(state.library).not.toHaveBeenCalled();
    });

    it('cannot open the queue or take a product of another person, a shared one or another scope', async () => {
      const mine = await (await createSmart()).json();
      expect((await getScope()).status).toBe(401);
      expect((await getScope(mine.emojiOffer.scope)).status).toBe(401);
      for (const id of ['existing', 'private', 'fake'])
        expect((await generate(mine.emojiOffer.scope, id)).status).toBe(404);

      state.user = { id: 'user-2', role: 'USER' };
      const theirs = await (await createSmart()).json();
      expect((await generate(mine.emojiOffer.scope, mine.product.id)).status).toBe(404);
      expect((await save(mine.emojiOffer.scope, mine.product.id)).status).toBe(404);
      expect((await generate(theirs.emojiOffer.scope, mine.product.id)).status).toBe(404);
      expect(state.generate).not.toHaveBeenCalled();
      expect(imageReservations()).toHaveLength(0);
    });

    it('is refused as a guest before anything is read or paid', async () => {
      const { emojiOffer, product } = await (await createSmart()).json();
      state.user = { id: 'user-1', role: 'USER', isGuest: true };
      expect((await generate(emojiOffer.scope, product.id)).status).toBe(403);
      expect((await save(emojiOffer.scope, product.id)).status).toBe(403);
      expect(state.generate).not.toHaveBeenCalled();
    });
  });
});
