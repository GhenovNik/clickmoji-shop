// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardMatch, ProductCard } from '@/lib/product-card';
import { newImportRequestId, type ImportIssue, type ImportLineChoice } from '@/lib/import-request';
import { createFakeCatalog, fakeVariant } from '@/test/fake-catalog-db';

// AGE-1979 matching regression tests (AC-1..AC-5) against the real route handlers, decision table,
// synonym dictionary, and word-order helper. Uses only public APIs present on origin/master 6555e8e
// so this exact file can be run on 6555e8e to demonstrate red AC-1 assertions.

const doubles = vi.hoisted(() => ({
  catalog: null as unknown as ReturnType<typeof import('@/test/fake-catalog-db').createFakeCatalog>,
  user: { id: 'user-m', role: 'USER', isGuest: false },
  enforceAiQuota: vi.fn(),
  checkRateLimit: vi.fn(),
  offerPendingEmoji: vi.fn(),
  analyzeSmartProduct: vi.fn(),
  importPrompts: [] as string[],
  importReply: (() => '[]') as (prompt: string) => string | Promise<string>,
  generateImage: vi.fn(),
  searchOverride: null as
    | null
    | ((
        term: string,
        options: { userId: string | null }
      ) => ProductCard[] | Promise<ProductCard[]>),
}));

vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: doubles.enforceAiQuota }));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: doubles.user } }),
  requireAdmin: async () => ({ session: { user: doubles.user } }),
}));
vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: doubles.checkRateLimit };
});
vi.mock('@/lib/services/pending-emoji', () => ({ offerPendingEmoji: doubles.offerPendingEmoji }));
vi.mock('@/lib/services/emoji-assets', () => ({
  generateEmojiImage: doubles.generateImage,
  generateAndUploadEmojiAsset: doubles.generateImage,
  uploadEmojiImage: doubles.generateImage,
  uploadEmojiBase64Image: doubles.generateImage,
}));
vi.mock('@/lib/services/ai-products', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/ai-products')>();
  return { ...actual, analyzeSmartProduct: doubles.analyzeSmartProduct };
});
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        doubles.importPrompts.push(contents);
        return { text: await doubles.importReply(contents) };
      },
      generateImages: async () => {
        doubles.generateImage('generateImages');
        return { generatedImages: [] };
      },
    };
  },
}));
vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: async () => true,
}));
vi.mock('@/lib/services/product-search', () => ({
  searchManyProducts: async (input: { terms: string[]; userId: string | null }) => {
    if (doubles.searchOverride) {
      return Promise.all(input.terms.map((term) => doubles.searchOverride!(term, input)));
    }
    return doubles.catalog.search.searchManyProducts(input);
  },
  visibleProductCards: (input: { ids: string[]; userId: string }) =>
    doubles.catalog.search.visibleProductCards(input),
}));
vi.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_, key) => {
        if (key === 'category') {
          return {
            findMany: async () => doubles.catalog.prisma.category.findMany(),
            findUnique: async ({ where }: { where: { id: string } }) => {
              const cats = await doubles.catalog.prisma.category.findMany();
              return cats.find((c) => c.id === where.id) ?? null;
            },
          };
        }
        if (key === 'user') {
          return {
            findUnique: async ({ where }: { where: { id: string } }) => {
              const found = doubles.catalog.state.users.find((u) => u.id === where.id);
              return found ? { ...found, role: doubles.user.role, isGuest: false } : null;
            },
            updateMany: (args: Parameters<typeof doubles.catalog.prisma.user.updateMany>[0]) =>
              doubles.catalog.prisma.user.updateMany(args),
          };
        }
        return Reflect.get(doubles.catalog.prisma, key);
      },
    }
  ),
}));

const { POST: smartCreate } = await import('@/app/api/products/smart-create/route');
const { POST: importText } = await import('@/app/api/lists/import-text/route');

const makeCard = (
  id: string,
  name: string,
  nameEn: string,
  match: CardMatch,
  variant?: { id: string; name: string; nameEn: string }
): ProductCard => ({
  ...fakeVariant(id, name, nameEn),
  isCustom: false,
  category: {
    id: 'cat-dairy',
    name: 'Молочные продукты',
    nameEn: 'Dairy',
    emoji: '🧺',
    isCustom: false,
    imageUrl: null,
  },
  variants: variant ? [fakeVariant(variant.id, variant.name, variant.nameEn)] : [],
  match,
  matchedVariant: variant ? fakeVariant(variant.id, variant.name, variant.nameEn) : null,
});

const cardIds = (cards: ProductCard[]) => cards.map((c) => c.matchedVariant?.id ?? c.id);

async function postSmartCreate(body: Record<string, unknown>) {
  const response = await smartCreate(
    new Request('http://localhost/api/products/smart-create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
      body: JSON.stringify(body),
    })
  );
  return { status: response.status, body: await response.json() };
}

async function postImport(body: {
  text: string;
  requestId?: string;
  choices?: ImportLineChoice[];
}) {
  const response = await importText(
    new Request('http://localhost/api/lists/import-text', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
      body: JSON.stringify({
        listId: 'list-m',
        requestId: body.requestId ?? newImportRequestId(),
        text: body.text,
        ...(body.choices && { choices: body.choices }),
      }),
    })
  );
  const json = await response.json();
  const unresolved: ImportIssue[] = json.results?.unresolved ?? [];
  return { status: response.status, body: json, unresolved };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
  doubles.catalog = createFakeCatalog();
  doubles.catalog.state.lists = [{ id: 'list-m', name: 'Покупки', userId: 'user-m' }];
  doubles.catalog.state.users = [{ id: 'user-m', createdProductsCount: 0 }];
  doubles.catalog.state.products = [
    {
      id: 'cilantro',
      name: 'Кинза',
      nameEn: 'Cilantro',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'salsa',
      name: 'Сальса',
      nameEn: 'Salsa',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'peas',
      name: 'Горох',
      nameEn: 'Peas',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'mushrooms',
      name: 'Грибы',
      nameEn: 'Mushrooms',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'cherry',
      name: 'Вишня',
      nameEn: 'Cherry',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'soda',
      name: 'Газировка',
      nameEn: 'Soda',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'dish-soap',
      name: 'Средство для ручного мытья посуды',
      nameEn: 'Dish soap',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'soap-dish',
      name: 'Мыльница',
      nameEn: 'Soap dish',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'tomato',
      name: 'Помидор',
      nameEn: 'Tomato',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'green-onion',
      name: 'Зеленый лук',
      nameEn: 'Green onion',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
    {
      id: 'apple',
      name: 'Яблоко',
      nameEn: 'Apple',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
      variants: [fakeVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp')],
    },
  ];
  doubles.enforceAiQuota.mockReset().mockResolvedValue(null);
  doubles.checkRateLimit
    .mockReset()
    .mockResolvedValue({ allowed: true, remaining: 19, resetAt: 0 });
  doubles.offerPendingEmoji
    .mockReset()
    .mockResolvedValue({ scope: 's', available: false, reason: 'disabled' });
  doubles.analyzeSmartProduct.mockReset();
  doubles.importPrompts = [];
  doubles.importReply = () => '[]';
  doubles.generateImage.mockReset();
  doubles.searchOverride = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('AC-1: the seven spec examples (no false non-rejectable exact)', () => {
  it('row 1 (draft): Кориандр / Coriander vs Кинза / Cilantro in smart-create (with and without category)', async () => {
    const before = await postSmartCreate({ productName: 'Кориандр' });
    expect(before.status).toBe(409);
    expect(before.body).toMatchObject({
      code: 'PRODUCT_CHOICE_REQUIRED',
      canReject: true,
      cards: [{ id: 'cilantro' }],
    });
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();

    for (const categoryName of ['Dairy', 'Unknown category']) {
      doubles.analyzeSmartProduct.mockResolvedValueOnce({
        result: { nameRu: 'Кориандр', nameEn: 'Coriander', categoryName },
        promptVersion: 'test',
        model: 'fake',
      });
      const res = await postSmartCreate({
        productName: 'Кориандр',
        confirmation: { name: 'Кориандр', rejected: ['cilantro'] },
      });
      expect(res.status).toBe(409);
      const blocksWithOther =
        res.body.code === 'PRODUCT_CHOICE_REQUIRED' &&
        res.body.canReject === false &&
        res.body.cards.some((c: ProductCard) => c.id === 'cilantro');
      expect(blocksWithOther).toBe(false);
    }
  });

  it.each([
    [
      'row 5 (draft, one language): Черешня / Cherry vs Вишня / Cherry',
      'Черешня',
      'Черешня',
      'Cherry',
      'cherry',
    ],
    [
      'row 6 (draft, one language): Сода / Soda vs Газировка / Soda',
      'Сода',
      'Сода',
      'Soda',
      'soda',
    ],
  ])(
    '%s in smart-create (with and without category)',
    async (_label, input, nameRu, nameEn, otherId) => {
      for (const categoryName of ['Dairy', 'Unknown category']) {
        doubles.analyzeSmartProduct.mockResolvedValueOnce({
          result: { nameRu, nameEn, categoryName },
          promptVersion: 'test',
          model: 'fake',
        });
        const res = await postSmartCreate({
          productName: input,
          confirmation: { name: input, rejected: [] },
        });
        expect(res.status).toBe(409);
        const blocksWithOther =
          res.body.code === 'PRODUCT_CHOICE_REQUIRED' &&
          res.body.canReject === false &&
          res.body.cards.some((c: ProductCard) => c.id === otherId);
        expect(blocksWithOther).toBe(false);
      }
    }
  );

  it.each([
    [
      'row 1 (draft): Кориандр / Coriander vs Кинза / Cilantro',
      'Кориандр',
      'Кориандр',
      'Coriander',
      'cilantro',
    ],
    [
      'row 5 (draft, one language): Черешня / Cherry vs Вишня / Cherry',
      'Черешня',
      'Черешня',
      'Cherry',
      'cherry',
    ],
    [
      'row 6 (draft, one language): Сода / Soda vs Газировка / Soda',
      'Сода',
      'Сода',
      'Soda',
      'soda',
    ],
  ])('%s in import-text', async (_label, input, nameRu, nameEn, otherId) => {
    doubles.importReply = () =>
      JSON.stringify([{ line: 1, nameRu, nameEn, categoryName: 'Dairy' }]);
    const res = await postImport({ text: input });
    const exactOther = res.unresolved.some(
      (issue) => issue.kind === 'exact' && issue.cards.some((c) => c.id === otherId)
    );
    expect(exactOther).toBe(false);
  });

  it.each([
    ['row 2 (input): Соус vs Сальса', 'Соус', 'salsa'],
    ['row 2 (input): Sauce vs Salsa', 'Sauce', 'salsa'],
    ['row 2 (input): соусы vs Сальса', 'соусы', 'salsa'],
    ['row 3 (input): Горошек vs Горох', 'Горошек', 'peas'],
    ['row 4 (input): Шампиньоны vs Грибы', 'Шампиньоны', 'mushrooms'],
    ['row 4 (input): шампиньон vs Грибы', 'шампиньон', 'mushrooms'],
  ])(
    '%s shows a rejectable hint before AI and runs one analysis after rejection',
    async (_label, input, otherId) => {
      const before = await postSmartCreate({ productName: input });
      expect(before.status).toBe(409);
      expect(before.body).toMatchObject({
        code: 'PRODUCT_CHOICE_REQUIRED',
        canReject: true,
        cards: [{ id: otherId }],
      });
      expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();

      doubles.analyzeSmartProduct.mockResolvedValueOnce({
        result: {
          nameRu: /[а-яё]/i.test(input) ? input : 'Домашний вариант',
          nameEn: /[а-яё]/i.test(input) ? 'Custom item' : input,
          categoryName: 'Dairy',
        },
        promptVersion: 'test',
        model: 'fake',
      });
      const afterReject = await postSmartCreate({
        productName: input,
        confirmation: { name: input, rejected: [otherId] },
      });
      expect(afterReject.status).toBe(409);
      expect(afterReject.body.code).toBe('PRODUCT_CONFIRMATION_REQUIRED');
      expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);

      const confirmedBody = {
        productName: input,
        draft: afterReject.body.draft,
        confirmation: { name: input, rejected: [otherId], draft: afterReject.body.draft },
      };
      const created = await postSmartCreate(confirmedBody);
      expect(created.status).toBe(200);
      expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);
      expect(doubles.generateImage).not.toHaveBeenCalled();

      // Repeating the confirmed request finds the created product without charging again.
      const repeated = await postSmartCreate(confirmedBody);
      expect(repeated.status).toBe(200);
      expect(repeated.body).toMatchObject({
        exists: true,
        product: { id: created.body.product.id },
      });
      expect(doubles.analyzeSmartProduct).toHaveBeenCalledTimes(1);

      const imp = await postImport({ text: input });
      expect(doubles.catalog.state.items.some((item) => item.productId === otherId)).toBe(false);
      expect(
        imp.unresolved.some((i) => i.kind === 'exact' && i.cards.some((c) => c.id === otherId))
      ).toBe(false);
    }
  );

  it('row 7 (input): Dish soap and Soap dish resolve cleanly to their own cards without AI', async () => {
    for (const [term, expectedId] of [
      ['Dish soap', 'dish-soap'],
      ['Soap dish', 'soap-dish'],
    ]) {
      const sc = await postSmartCreate({ productName: term });
      expect(sc.status).toBe(200);
      expect(sc.body).toMatchObject({ exists: true, product: { id: expectedId } });
    }
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();
  });
});

describe('AC-3: priority matrix for direct exact by the user words', () => {
  const directCard = makeCard('direct', 'Товар', 'Item', 'exact');
  const draftCard = makeCard('draft-hit', 'Другой', 'Other', 'exact');
  const draft = { nameRu: 'Другой', nameEn: 'Other', categoryId: 'cat-dairy' };

  // The card the search returns is a product of the catalog: an item is made only for a product
  // that is there and visible.
  beforeEach(() => {
    doubles.catalog.state.products.push({
      id: 'direct',
      name: 'Товар',
      nameEn: 'Item',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    });
  });

  it('primary search: smart-create and import-text take direct exact before AI and draft', async () => {
    doubles.searchOverride = (term) => (term === 'Товар' ? [directCard] : [draftCard]);

    const sc = await postSmartCreate({
      productName: 'Товар',
      draft,
      confirmation: { name: 'Товар', rejected: ['direct'], draft },
    });
    expect(sc.status).toBe(200);
    expect(sc.body).toMatchObject({ exists: true, product: { id: 'direct' } });
    expect(doubles.analyzeSmartProduct).not.toHaveBeenCalled();

    const imp = await postImport({
      text: 'Товар',
      choices: [{ line: 0, draft, confirmation: { name: 'Товар', rejected: ['direct'], draft } }],
    });
    expect(doubles.catalog.state.items).toMatchObject([{ productId: 'direct' }]);
    expect(imp.unresolved).toEqual([]);
    expect(doubles.importPrompts).toEqual([]);
  });

  it('after AI: smart-create (with category) prefers direct exact over draft', async () => {
    let calls = 0;
    doubles.searchOverride = (term) => {
      calls += 1;
      if (calls === 1) return [];
      return term === 'Товар' ? [directCard] : [draftCard];
    };
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: { nameRu: 'Другой', nameEn: 'Other', categoryName: 'Dairy' },
      promptVersion: 'test',
      model: 'fake',
    });

    const sc = await postSmartCreate({
      productName: 'Товар',
      confirmation: { name: 'Товар', rejected: [] },
    });
    expect(sc.status).toBe(200);
    expect(sc.body).toMatchObject({ exists: true, product: { id: 'direct' } });
  });

  it('after AI: smart-create (without category) prefers direct exact over draft', async () => {
    let calls = 0;
    doubles.searchOverride = (term) => {
      calls += 1;
      if (calls === 1) return [];
      return term === 'Товар' ? [directCard] : [draftCard];
    };
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: { nameRu: 'Другой', nameEn: 'Other', categoryName: 'Unknown category' },
      promptVersion: 'test',
      model: 'fake',
    });

    const sc = await postSmartCreate({
      productName: 'Товар',
      confirmation: { name: 'Товар', rejected: [] },
    });
    expect(sc.status).toBe(200);
    expect(sc.body).toMatchObject({ exists: true, product: { id: 'direct' } });
  });

  it('after AI: import-text (proposeParsed) prefers direct exact over draft without auto-adding', async () => {
    let step = 0;
    doubles.searchOverride = (term) => {
      step += 1;
      if (step === 1) return [];
      return term === 'Товар' ? [directCard] : [draftCard];
    };
    doubles.importReply = () =>
      JSON.stringify([{ line: 1, nameRu: 'Другой', nameEn: 'Other', categoryName: 'Dairy' }]);

    const imp = await postImport({ text: 'Товар' });
    expect(doubles.catalog.state.items).toEqual([]);
    expect(imp.unresolved).toHaveLength(1);
    expect(imp.unresolved[0].kind).toBe('exact');
    expect(cardIds(imp.unresolved[0].cards)).toEqual(['direct']);
  });

  it('before write (under lock): smart-create prefers direct exact on confirmed save', async () => {
    let calls = 0;
    doubles.searchOverride = (term) => {
      calls += 1;
      // First decision (calls 1..3): nothing blocks creation. Under lock (calls 4..6): direct exact appeared.
      if (calls <= 3) return [];
      return term === 'Товар' ? [directCard] : [draftCard];
    };

    const sc = await postSmartCreate({
      productName: 'Товар',
      draft,
      confirmation: { name: 'Товар', rejected: [], draft },
    });
    expect(sc.status).toBe(200);
    expect(sc.body).toMatchObject({ exists: true, product: { id: 'direct' } });
    expect(doubles.catalog.state.products.filter((p) => p.createdById === 'user-m')).toEqual([]);
  });

  it('before write (under lock): import-text adds direct exact on confirmed save', async () => {
    let calls = 0;
    doubles.searchOverride = (term) => {
      calls += 1;
      // planLines (calls 1..3): nothing blocks creation. writePlan under lock (calls 4..6): direct exact appeared.
      if (calls <= 3) return [];
      return term === 'Товар' ? [directCard] : [draftCard];
    };

    const imp = await postImport({
      text: 'Товар',
      choices: [{ line: 0, draft, confirmation: { name: 'Товар', rejected: [], draft } }],
    });
    expect(doubles.catalog.state.items).toMatchObject([{ productId: 'direct' }]);
    expect(doubles.catalog.state.products.filter((p) => p.createdById === 'user-m')).toEqual([]);
    expect(imp.unresolved).toEqual([]);
  });
});

describe('AC-3: smart-create without category uses decide (no separate draftExact)', () => {
  it('one-language draft match gives canReject: true instead of blocking', async () => {
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: { nameRu: 'Черешня', nameEn: 'Cherry', categoryName: 'Unknown category' },
      promptVersion: 'test',
      model: 'fake',
    });
    const res = await postSmartCreate({
      productName: 'Черешня',
      confirmation: { name: 'Черешня', rejected: [] },
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'PRODUCT_CHOICE_REQUIRED',
      canReject: true,
      cards: [{ id: 'cherry' }],
      draft: { nameRu: 'Черешня', nameEn: 'Cherry' },
    });
  });

  it('two-language draft match to the same card stays canReject: false', async () => {
    doubles.analyzeSmartProduct.mockResolvedValueOnce({
      result: { nameRu: 'Вишня', nameEn: 'Cherry', categoryName: 'Unknown category' },
      promptVersion: 'test',
      model: 'fake',
    });
    const res = await postSmartCreate({
      productName: 'вишенка',
      confirmation: { name: 'вишенка', rejected: [] },
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'PRODUCT_CHOICE_REQUIRED',
      canReject: false,
      cards: [{ id: 'cherry' }],
      draft: { nameRu: 'Вишня', nameEn: 'Cherry' },
    });
  });
});

describe('AC-5: mixed import list with repeat and no extra AI/image calls', () => {
  it('keeps former false exact out of AI before rejection, allows only it after, and skips already processed lines', async () => {
    // Simulate real pg_trgm returning Peas as fuzzy for the Russian green-peas word (sim = 0.4).
    doubles.searchOverride = async (term, input) => {
      if (term.toLowerCase() === 'горошек') return [makeCard('peas', 'Горох', 'Peas', 'fuzzy')];
      const [cards] = await doubles.catalog.search.searchManyProducts({ ...input, terms: [term] });
      return cards;
    };
    doubles.importReply = () =>
      JSON.stringify([
        { line: 1, nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Dairy' },
      ]);

    const step1Id = newImportRequestId();
    const step1 = await postImport({
      requestId: step1Id,
      text: 'кинза\nгорошек\nтархун',
    });
    expect(step1.status).toBe(200);
    expect(doubles.catalog.state.items).toMatchObject([{ productId: 'cilantro' }]);
    expect(doubles.importPrompts).toHaveLength(1);
    const firstPayload = doubles.importPrompts[0].split('"""')[1].trim();
    expect(firstPayload).toBe('1. тархун');

    // Repeat step 1: same result, no extra writes or AI calls.
    const step1Repeat = await postImport({
      requestId: step1Id,
      text: 'кинза\nгорошек\nтархун',
    });
    expect(step1Repeat.body).toEqual(step1.body);
    expect(doubles.catalog.state.items).toHaveLength(1);
    expect(doubles.importPrompts).toHaveLength(1);

    const peasIssue = step1.unresolved.find((i) => i.name.toLowerCase() === 'горошек')!;
    const tarragonIssue = step1.unresolved.find((i) => i.name.toLowerCase() === 'тархун')!;
    expect(peasIssue.kind).toBe('similar');
    expect(tarragonIssue.kind).toBe('new');

    // Step 2: reject Peas for the green-peas line AND confirm the ready tarragon draft; cilantro is omitted.
    doubles.importReply = () =>
      JSON.stringify([
        { line: 1, nameRu: 'Зеленый горошек', nameEn: 'Green peas', categoryName: 'Dairy' },
      ]);
    const step2Id = newImportRequestId();
    const step2Choices: ImportLineChoice[] = [
      {
        line: 0,
        confirmation: { name: 'горошек', rejected: ['peas'] },
      },
      {
        line: 1,
        draft: tarragonIssue.draft,
        confirmation: { name: 'тархун', rejected: [], draft: tarragonIssue.draft },
      },
    ];
    const step2 = await postImport({
      requestId: step2Id,
      text: 'горошек\nтархун',
      choices: step2Choices,
    });
    expect(step2.status).toBe(200);
    expect(doubles.importPrompts).toHaveLength(2);
    const secondPayload = doubles.importPrompts[1].split('"""')[1].trim();
    expect(secondPayload).toBe('1. горошек');
    expect(doubles.catalog.state.products.some((p) => p.name === 'Тархун')).toBe(true);
    expect(doubles.generateImage).not.toHaveBeenCalled();

    // Repeat step 2: no extra writes, no extra AI calls, no paid image.
    const step2Repeat = await postImport({
      requestId: step2Id,
      text: 'горошек\nтархун',
      choices: step2Choices,
    });
    expect(step2Repeat.body).toEqual(step2.body);
    expect(doubles.importPrompts).toHaveLength(2);
    expect(doubles.catalog.state.products.filter((p) => p.name === 'Тархун')).toHaveLength(1);
    expect(doubles.generateImage).not.toHaveBeenCalled();

    // Step 3: confirm ready draft for the green-peas line -> 0 new AI calls, 0 paid images.
    const peasDraft = step2.unresolved.find((i) => i.name.toLowerCase() === 'горошек')!.draft!;
    const step3 = await postImport({
      text: 'горошек',
      choices: [
        {
          line: 0,
          draft: peasDraft,
          confirmation: { name: 'горошек', rejected: ['peas'], draft: peasDraft },
        },
      ],
    });
    expect(step3.status).toBe(200);
    expect(doubles.importPrompts).toHaveLength(2);
    expect(doubles.catalog.state.products.some((p) => p.name === 'Зеленый горошек')).toBe(true);
    expect(doubles.generateImage).not.toHaveBeenCalled();
  });

  it('sends only the unknown line on related words and parses only the rejected line next', async () => {
    doubles.importReply = () =>
      JSON.stringify([
        { line: 1, nameRu: 'Тархун', nameEn: 'Tarragon drink', categoryName: 'Dairy' },
      ]);

    const step1Id = newImportRequestId();
    const step1 = await postImport({
      requestId: step1Id,
      text: 'кинза\nСоус\nШампиньоны\nредкийтархун',
    });
    expect(step1.status).toBe(200);
    expect(doubles.catalog.state.items).toMatchObject([{ productId: 'cilantro' }]);
    expect(doubles.importPrompts).toHaveLength(1);
    expect(doubles.importPrompts[0].split('"""')[1].trim()).toBe('1. редкийтархун');
    expect(step1.unresolved.find((i) => i.name === 'Соус')).toMatchObject({
      kind: 'similar',
      cards: [{ id: 'salsa' }],
    });
    expect(step1.unresolved.find((i) => i.name === 'Шампиньоны')).toMatchObject({
      kind: 'similar',
      cards: [{ id: 'mushrooms' }],
    });

    // Repeat step 1: idempotent.
    const step1Repeat = await postImport({
      requestId: step1Id,
      text: 'кинза\nСоус\nШампиньоны\nредкийтархун',
    });
    expect(step1Repeat.body).toEqual(step1.body);
    expect(doubles.importPrompts).toHaveLength(1);

    const tarragonDraft = step1.unresolved.find(
      (i) => i.name.toLowerCase() === 'редкийтархун'
    )!.draft!;
    doubles.importReply = () =>
      JSON.stringify([
        { line: 1, nameRu: 'Соус барбекю', nameEn: 'Barbecue dip', categoryName: 'Dairy' },
      ]);
    const step2Id = newImportRequestId();
    const step2Choices: ImportLineChoice[] = [
      { line: 0, confirmation: { name: 'Соус', rejected: ['salsa'] } },
      {
        line: 2,
        draft: tarragonDraft,
        confirmation: { name: 'редкийтархун', rejected: [], draft: tarragonDraft },
      },
    ];
    const step2 = await postImport({
      requestId: step2Id,
      text: 'Соус\nШампиньоны\nредкийтархун',
      choices: step2Choices,
    });
    expect(step2.status).toBe(200);
    expect(doubles.importPrompts).toHaveLength(2);
    expect(doubles.importPrompts[1].split('"""')[1].trim()).toBe('1. Соус');
    expect(step2.unresolved.find((i) => i.name === 'Шампиньоны')).toMatchObject({
      kind: 'similar',
      cards: [{ id: 'mushrooms' }],
    });
    expect(doubles.catalog.state.products.some((p) => p.name === 'Тархун')).toBe(true);
    expect(doubles.generateImage).not.toHaveBeenCalled();

    // Repeat step 2: no extra AI call or duplicate product.
    expect(
      (
        await postImport({
          requestId: step2Id,
          text: 'Соус\nШампиньоны\nредкийтархун',
          choices: step2Choices,
        })
      ).body
    ).toEqual(step2.body);
    expect(doubles.importPrompts).toHaveLength(2);

    // Confirm ready draft for the rejected line -> 0 new AI calls, 0 paid images.
    const sauceDraft = step2.unresolved.find((i) => i.name === 'Соус')!.draft!;
    const step3 = await postImport({
      text: 'Соус',
      choices: [
        {
          line: 0,
          draft: sauceDraft,
          confirmation: { name: 'Соус', rejected: ['salsa'], draft: sauceDraft },
        },
      ],
    });
    expect(step3.status).toBe(200);
    expect(doubles.importPrompts).toHaveLength(2);
    expect(doubles.catalog.state.products.some((p) => p.name === 'Соус барбекю')).toBe(true);
    expect(doubles.generateImage).not.toHaveBeenCalled();
  });
});
