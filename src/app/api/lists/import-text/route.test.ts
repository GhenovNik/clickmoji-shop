// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCALIZED_API_ERROR_HEADER, LOCALIZED_API_ERROR_VALUE } from '@/lib/api-error-source';

// Owner report: pasting products that all exist in the catalog does not fill the list. The route
// and the AI response parsing run for real here; only the @google/genai SDK and the database are
// faked. The same scenarios run against PostgreSQL in import-text.integration.test.ts.

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  reply: '',
  prompts: [] as string[],
  products: [] as Row[],
  items: [] as Row[],
  failCatalog: false,
  failCreate: false,
  failItem: false,
  rateLimited: false,
  role: 'USER',
  offerPendingEmoji: vi.fn(),
  record: vi.fn(),
}));

vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: state.record,
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        state.prompts.push(contents);
        return { text: state.reply };
      },
    };
  },
}));

vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: 'user-b', role: state.role } } }),
}));

vi.mock('@/lib/services/pending-emoji', () => ({ offerPendingEmoji: state.offerPendingEmoji }));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return {
    ...actual,
    checkRateLimit: async () =>
      state.rateLimited
        ? { allowed: false, remaining: 0, resetAt: Date.now() + 60_000 }
        : { allowed: true, remaining: 1, resetAt: 0 },
  };
});

// The daily AI budget is covered by src/app/api/ai-daily-quota.test.ts.
vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: async () => null }));

vi.mock('@/lib/prisma', () => {
  // Prisma `where` subset used by the route: equality, `equals` with mode, OR and AND.
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === 'OR') return (value as Row[]).some((clause) => matches(row, clause));
      if (key === 'AND') return (value as Row[]).every((clause) => matches(row, clause));
      if (value && typeof value === 'object' && 'equals' in value) {
        const fold = (v: unknown) =>
          (value as Row).mode === 'insensitive' ? String(v).toLowerCase() : v;
        return fold(row[key]) === fold((value as Row).equals);
      }
      return row[key] === value;
    });
  let sequence = 0;
  return {
    prisma: {
      list: { findUnique: async () => ({ id: 'list-b', userId: 'user-b' }) },
      category: {
        findMany: async () => [
          { id: 'cat-dairy', name: 'Молочные продукты', nameEn: 'Dairy', order: 1 },
          { id: 'cat-bakery', name: 'Хлеб и выпечка', nameEn: 'Bread & Bakery', order: 2 },
        ],
      },
      product: {
        findFirst: async ({ where }: { where: Row }) =>
          state.products.find((row) => matches(row, where)) ?? null,
        findMany: async ({ where }: { where: Row }) => {
          if (state.failCatalog) throw new Error('catalog read failed');
          return state.products.filter((row) => matches(row, where));
        },
        create: async ({ data }: { data: Row }) => {
          if (state.failCreate) throw new Error('insert refused');
          const row = { id: `new-${++sequence}`, ...data };
          state.products.push(row);
          return row;
        },
      },
      item: {
        create: async ({ data }: { data: Row }) => {
          if (state.failItem && data.productId === 'eggs') throw new Error('insert refused');
          state.items.push(data);
          return data;
        },
      },
    },
  };
});

const { POST } = await import('./route');

const catalogProduct = (id: string, name: string, nameEn: string, categoryId: string) => ({
  id,
  name,
  nameEn,
  categoryId,
  isGlobal: true,
  createdById: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
});

async function runImportText(reply: string, text = 'Молоко\nЯйца\nХлеб белый', cookie?: string) {
  state.reply = reply;
  const response = await POST(
    new Request('http://localhost/api/lists/import-text', {
      method: 'POST',
      // Without a cookie the server answers in its default language, English.
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({ text, listId: 'list-b' }),
    })
  );
  return {
    status: response.status,
    body: await response.json(),
    addedProductIds: state.items.map((item) => item.productId),
    itemNotes: state.items.map((item) => item.note),
    createdProducts: state.products.filter((row) => row.createdById === 'user-b').length,
    prompt: state.prompts.at(-1) ?? '',
  };
}

const runImport = (reply: unknown[], text?: string) => runImportText(JSON.stringify(reply), text);

const milk = { nameRu: 'Молоко', nameEn: 'Milk', categoryName: 'Dairy', emoji: '🥛' };
const eggs = { nameRu: 'Яйца', nameEn: 'Eggs', categoryName: 'Dairy', emoji: '🥚' };
const bread = {
  nameRu: 'Хлеб белый',
  nameEn: 'White Bread',
  categoryName: 'Bread & Bakery',
  emoji: '🍞',
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.env.GOOGLE_GENAI_API_KEY = 'synthetic-google-genai-key-for-tests';
  state.prompts = [];
  state.items = [];
  state.failCatalog = false;
  state.failCreate = false;
  state.failItem = false;
  state.rateLimited = false;
  state.role = 'USER';
  state.offerPendingEmoji
    .mockReset()
    .mockResolvedValue({ scope: 'batch-scope', available: true, reason: null });
  state.record.mockReset().mockResolvedValue(true);
  state.products = [
    catalogProduct('milk', 'Молоко', 'Milk', 'cat-dairy'),
    catalogProduct('eggs', 'Яйца', 'Eggs', 'cat-dairy'),
    catalogProduct('bread', 'Хлеб белый', 'White Bread', 'cat-bakery'),
  ];
});

describe('POST /api/lists/import-text with products that exist in the catalog', () => {
  it('adds them when the model echoes the catalog names exactly', async () => {
    const result = await runImport([milk, eggs, bread]);

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['milk', 'eggs', 'bread']);
    expect(result.createdProducts).toBe(0);
  });

  it('adds them when the category comes back in the form the prompt lists it', async () => {
    const result = await runImport([
      { ...milk, categoryName: 'Dairy (Молочные продукты)' },
      { ...eggs, categoryName: 'dairy' },
      { ...bread, categoryName: 'Хлеб и выпечка' },
    ]);

    expect(result.status).toBe(200);
    expect(result.body.results.failed).toEqual([]);
    expect(result.addedProductIds).toEqual(['milk', 'eggs', 'bread']);
  });

  it('adds an existing product whose category the model got wrong', async () => {
    const result = await runImport([{ ...milk, categoryName: 'Beverages' }]);

    expect(result.addedProductIds).toEqual(['milk']);
    expect(result.createdProducts).toBe(0);
  });

  it('reuses the catalog product despite different letter case or spaces', async () => {
    const result = await runImport([{ ...milk, nameRu: ' молоко ', nameEn: 'MILK' }]);

    expect(result.addedProductIds).toEqual(['milk']);
    expect(result.createdProducts).toBe(0);
  });

  it('still matches a numbered name approximately against the existing catalog', async () => {
    state.products.push(catalogProduct('vitamin', 'Витамин B6', 'Vitamin B6', 'cat-dairy'));
    const result = await runImport(
      [{ nameRu: 'Витамин B12', nameEn: 'Vitamin B12', categoryName: 'Dairy', emoji: '📦' }],
      'Vitamin B12'
    );

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['vitamin']);
    expect(result.createdProducts).toBe(0);
  });

  it('keeps the valid entries and reports a malformed one as failed', async () => {
    const result = await runImport([
      milk,
      { nameRu: '???', nameEn: '', categoryName: 'Dairy', emoji: '' },
      eggs,
    ]);

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['milk', 'eggs']);
    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: '???', nameEn: '' },
        reason: 'The AI returned an entry it could not recognise',
      },
    ]);
  });

  it('reports malformed entries as a strings-only DTO with fallback names', async () => {
    const result = await runImport([
      milk,
      { nameRu: { text: 'Сыр' }, nameEn: ['Cheese'], categoryName: 'Dairy', emoji: 7 },
      'just a string',
    ]);

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['milk']);
    const unrecognized = {
      product: { nameRu: 'Unrecognized item', nameEn: '' },
      reason: 'The AI returned an entry it could not recognise',
    };
    expect(result.body.results.failed).toEqual([unrecognized, unrecognized]);
  });
});

describe('POST /api/lists/import-text with unknown products', () => {
  it.each([
    ['Свёкла', 'Beetroot', 'Свекла', 'Beetroot', [null, null]],
    ['Кока-кола', 'Coca-Cola', 'Кока кола', 'coca  cola', [null, null]],
    ['Свекла.', 'Beetroot.', 'Свекла', 'Beetroot', [null, null]],
    ['Кефир 1 л', 'Kefir 1 L', 'Кефир 2 л', 'Kefir 2 L', ['1 л', '2 л']],
    ['Кефир', 'Kefir (1.5 L)', 'Кефир', 'Kefir 2L', [null, null]],
    ['Кефир (в стекле)', 'Kefir', 'Кефир', 'Kefir', ['в стекле', null]],
    ['Рис (1 кг)', 'Rice', 'Рис', 'Rice', ['1 кг', null]],
    ['Рис1 кг', 'Rice', 'Рис', 'Rice', ['1 кг', null]],
    ['Рис (2 упаковки)', 'Rice', 'Рис', 'Rice', ['2 упаковки', null]],
    ['Рис', 'Rice (2 packs)', 'Рис', 'Rice', [null, null]],
    ['Кефир', 'Kefir (1 liter)', 'Кефир', 'Kefir', [null, null]],
    ['Кефир', 'Kefir 1 liter', 'Кефир', 'Kefir', [null, null]],
    ['Кефир', 'Kefir (2 litres)', 'Кефир', 'Kefir 250 millilitres', [null, null]],
    ['Рис', 'Rice (500 grams)', 'Рис', 'Rice', [null, null]],
    ['Рис', 'Rice (2 lbs)', 'Рис', 'Rice', [null, null]],
    ['Рис', 'Rice (1 pound)', 'Рис', 'Rice 2 kilograms', [null, null]],
    ['Вода', 'Water (6 cans)', 'Вода', 'Water', [null, null]],
    ['Вода', 'Water (1 bottle)', 'Вода', 'Water 12 ounces', [null, null]],
    ['Пиво (3 банки)', 'Beer', 'Пиво', 'Beer', ['3 банки', null]],
    ['Пиво 3 банки', 'Beer', 'Пиво', 'Beer', [null, null]],
    [
      'Сливки (жирность 3,2%, 2 уп)',
      'Cream',
      'Сливки (3.2%)',
      'Cream',
      ['3,2%, 2 уп, жирность 3,2%, 2 уп', '3.2%'],
    ],
  ])(
    'reuses the product for %s (%s) and %s (%s)',
    async (nameRu, nameEn, otherRu, otherEn, notes) => {
      state.role = 'ADMIN';
      const first = { nameRu, nameEn, categoryName: 'Dairy', emoji: '📦' };
      const result = await runImport(
        [first, { ...first, nameRu: otherRu, nameEn: otherEn }],
        `${nameRu}\n${otherRu}`
      );

      expect(result.status).toBe(200);
      expect(result.createdProducts).toBe(1);
      const createdId = state.products.at(-1)?.id;
      expect(result.addedProductIds).toEqual([createdId, createdId]);
      expect(result.itemNotes).toEqual(notes);
      expect(result.body.results).toEqual({
        created: [{ name: nameEn, category: 'Dairy', note: notes[0] ?? undefined }],
        added: notes.map((note) => ({ name: nameEn, category: 'Dairy', note: note ?? undefined })),
        skipped: [],
        failed: [],
        emojiOffer: { scope: 'batch-scope', available: true, reason: null },
      });
      expect(state.offerPendingEmoji).toHaveBeenCalledExactlyOnceWith(
        'user-b',
        [createdId],
        'list-b'
      );
    }
  );

  it.each([
    ['Витамин B6', 'Vitamin B6', 'Витамин B12', 'Vitamin B12'],
    ['Витамин (B6)', 'Vitamin (B6)', 'Витамин (B12)', 'Vitamin (B12)'],
    ['Витамин B6G', 'Vitamin B6G', 'Витамин B12G', 'Vitamin B12G'],
    ['Витамин (B6)', 'Vitamin', 'Витамин (B12)', 'Vitamin'],
    ['Молоко (3,2%)', 'Milk', 'Молоко (1,5%)', 'Milk'],
    ['Добавка (Omega-3)', 'Supplement', 'Добавка (Omega-6)', 'Supplement'],
  ])(
    'keeps %s (%s) distinct from %s (%s) and reuses the first product',
    async (ru6, en6, ru12, en12) => {
      state.role = 'ADMIN';
      state.products = [];
      const b6 = { nameRu: ru6, nameEn: en6, categoryName: 'Dairy', emoji: '📦' };
      const b12 = { ...b6, nameRu: ru12, nameEn: en12 };

      const result = await runImport(
        [
          b6,
          b12,
          {
            ...b6,
            nameRu: ru6.toLowerCase().replace(' ', '   '),
            nameEn: en6.toUpperCase(),
            note: '2 pcs',
          },
        ],
        `${en6}\n${en12}\n${en6}, 2 pcs`
      );

      expect(result.status).toBe(200);
      expect(result.createdProducts).toBe(2);
      const [b6Id, b12Id] = state.products.slice(-2).map(({ id }) => id);
      expect(result.addedProductIds).toEqual([b6Id, b12Id, b6Id]);
      expect(result.itemNotes[2]).toContain('2 pcs');
      expect(result.body.results).toMatchObject({
        created: [{ name: en6 }, { name: en12 }],
        added: [{ name: en6 }, { name: en12 }, { name: en6 }],
        failed: [],
        emojiOffer: { scope: 'batch-scope', available: true, reason: null },
      });
      expect(state.offerPendingEmoji).toHaveBeenCalledExactlyOnceWith(
        'user-b',
        [b6Id, b12Id],
        'list-b'
      );
    }
  );
  it('does not reuse a batch ID for ambiguous numeric qualifiers, even when repeated', async () => {
    state.role = 'ADMIN';
    const plain = { nameRu: 'Рис', nameEn: 'Rice', categoryName: 'Dairy', emoji: '📦' };
    const ambiguous = { ...plain, nameRu: 'Рис (12)' };
    const result = await runImport([plain, ambiguous, ambiguous, plain], 'Рис\nРис (12)');

    expect(result.status).toBe(200);
    expect(result.createdProducts).toBe(3);
    const [plainId, firstAmbiguousId, secondAmbiguousId] = state.products
      .slice(-3)
      .map(({ id }) => id);
    expect(result.addedProductIds).toEqual([plainId, firstAmbiguousId, secondAmbiguousId, plainId]);
    expect(result.body.results.created).toEqual([
      { name: 'Rice', category: 'Dairy' },
      { name: 'Rice', category: 'Dairy', note: '12', possibleDuplicate: true },
      { name: 'Rice', category: 'Dairy', note: '12', possibleDuplicate: true },
    ]);
    expect(state.offerPendingEmoji).toHaveBeenCalledExactlyOnceWith(
      'user-b',
      [plainId, firstAmbiguousId, secondAmbiguousId],
      'list-b'
    );
  });

  it('creates only the unknown product, privately, and adds all of them', async () => {
    const result = await runImport([
      milk,
      { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Dairy', emoji: '🥤', note: '2' },
    ]);

    expect(result.status).toBe(200);
    const created = state.products.at(-1);
    expect(created).toMatchObject({ name: 'Тархун', isGlobal: false, createdById: 'user-b' });
    expect(result.addedProductIds).toEqual(['milk', created?.id]);
    expect(result.createdProducts).toBe(1);
  });

  it('reports an unknown product with an unknown category as failed and adds the rest', async () => {
    const result = await runImport([
      milk,
      { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Beverages', emoji: '🥤' },
    ]);

    expect(result.addedProductIds).toEqual(['milk']);
    // Failed valid entries use the same strings-only DTO: no emoji, note or category echoed.
    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: 'Тархун', nameEn: 'Tarragon soda' },
        reason: 'Category "Beverages" not found',
      },
    ]);
  });
});

describe('catalog-aware text import prompt', () => {
  it('shows the visible catalog and the category hints without a translate-to-Russian task', async () => {
    const result = await runImport([milk]);

    expect(result.prompt).toContain('- milk | Молоко | Milk | Молочные продукты');
    expect(result.prompt).toContain('existingProductId');
    expect(result.prompt).toContain('Dairy (Молочные продукты) — milk, cream, sour cream');
    expect(result.prompt).toContain('food and drinks never belong to a pharmacy');
    expect(result.prompt).toMatch(/сметана, сливки, кефир -> 🥛/);
    expect(result.prompt).not.toMatch(/translate each product/i);
    expect(result.prompt).not.toContain(
      'Translate each product to Russian (nameRu) and English (nameEn)'
    );
  });

  it('reuses the catalog product returned by id', async () => {
    const result = await runImport([{ existingProductId: 'bread', note: '1 батон' }], 'Хлеб');

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['bread']);
    expect(result.itemNotes).toEqual(['1 батон']);
    expect(result.createdProducts).toBe(0);
  });

  it('ignores an id outside the visible catalog and matches the name instead', async () => {
    const result = await runImport([{ existingProductId: 'ghost-id', nameRu: 'Молоко' }], 'Молоко');

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['milk']);
    expect(result.createdProducts).toBe(0);
  });
});

describe('no double translation and quantity notes', () => {
  it('creates "сметана 20%" as "Сметана" with the closest dairy emoji 🥛 and the note "20%"', async () => {
    const result = await runImport(
      [{ nameRu: 'сметана 20%', nameEn: 'Sour cream', categoryName: 'Dairy', emoji: '🥛' }],
      'сметана 20%'
    );

    expect(result.status).toBe(200);
    expect(result.createdProducts).toBe(1);
    const created = state.products.at(-1);
    expect(created).toMatchObject({
      name: 'Сметана',
      nameEn: 'Sour cream',
      emoji: '🥛',
      categoryId: 'cat-dairy',
    });
    expect(result.itemNotes).toEqual(['20%']);
    expect(result.addedProductIds).toEqual([created?.id]);
  });

  it('turns "сливки 33%" into "Сливки" with note "33%", never "Крем"', async () => {
    const result = await runImport(
      [{ nameRu: 'сливки 33%', nameEn: 'Cream', categoryName: 'Dairy', emoji: '🥛' }],
      'сливки 33%'
    );

    const created = state.products.at(-1);
    expect(created).toMatchObject({ name: 'Сливки', categoryId: 'cat-dairy' });
    expect(created?.name).not.toBe('Крем');
    expect(result.itemNotes).toEqual(['33%']);
  });

  it('reuses the catalog "Молоко" when the model writes "Молоко 2.5%"', async () => {
    const result = await runImport(
      [{ nameRu: 'Молоко 2.5%', nameEn: 'Milk', categoryName: 'Dairy', emoji: '🥛' }],
      'Молоко 2.5%'
    );

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['milk']);
    expect(result.itemNotes).toEqual(['2.5%']);
    expect(result.createdProducts).toBe(0);
  });

  it('keeps the box placeholder only when the model returned no valid emoji', async () => {
    const result = await runImport(
      [{ nameRu: 'сметана', nameEn: 'Sour cream', categoryName: 'Dairy', emoji: 'not-an-emoji' }],
      'сметана'
    );

    expect(state.products.at(-1)).toMatchObject({ emoji: '📦' });
    expect(result.createdProducts).toBe(1);
  });
});

describe('import failure paths', () => {
  it('answers 500 without a provider call when the visible catalog cannot be read', async () => {
    state.failCatalog = true;

    const result = await runImport([milk]);

    expect(result.status).toBe(500);
    expect(state.prompts).toEqual([]);
    expect(state.items).toEqual([]);
  });

  it('reports a provider reply that is not a JSON array as 500 and adds nothing', async () => {
    const result = await runImportText('not-json');

    expect(result.status).toBe(500);
    expect(state.items).toEqual([]);
  });

  it('reports a refused product insert for that entry and keeps the rest', async () => {
    state.failCreate = true;

    const result = await runImport(
      [{ nameRu: 'Сметана', nameEn: 'Sour cream', categoryName: 'Dairy', emoji: '🥛' }, milk],
      'сметана\nМолоко'
    );

    expect(result.status).toBe(200);
    expect(result.addedProductIds).toEqual(['milk']);
    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: 'Сметана', nameEn: 'Sour cream' },
        // The raw database error stays in the server log.
        reason: 'Could not add the item',
      },
    ]);
  });
});

describe('import messages follow the request language', () => {
  async function tooLong(headers: Record<string, string>) {
    const response = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ text: 'x'.repeat(2001), listId: 'list-b' }),
      })
    );
    return { status: response.status, body: await response.json() };
  }

  it('answers in Russian for the Russian interface', async () => {
    expect(await tooLong({ cookie: 'NEXT_LOCALE=ru' })).toEqual({
      status: 400,
      body: { error: 'Текст слишком длинный: не больше 2000 символов' },
    });
  });

  it('answers in English for the English interface', async () => {
    expect(await tooLong({ cookie: 'NEXT_LOCALE=en' })).toEqual({
      status: 400,
      body: { error: 'The text is too long: at most 2000 characters' },
    });
  });

  it('rejects invalid JSON (400), invalid listId (400), and oversized payload (413) in the request language without calling AI', async () => {
    const badJsonMarker = 'secret-import-body-snippet';
    const invalidJsonRes = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
        body: `{"text":"Молоко", "bad": "${badJsonMarker}`,
      })
    );
    expect(invalidJsonRes.status).toBe(400);
    expect(await invalidJsonRes.json()).toEqual({ error: 'Некорректный запрос' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(badJsonMarker);

    const invalidListIdRes = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=en' },
        body: JSON.stringify({ text: 'Milk', listId: 'bad list id!' }),
      })
    );
    expect(invalidListIdRes.status).toBe(400);
    expect(await invalidListIdRes.json()).toEqual({ error: 'Invalid request' });

    const oversizedRes = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=en' },
        body: JSON.stringify({ text: 'Milk', listId: 'list-b', extra: 'x'.repeat(20_000) }),
      })
    );
    expect(oversizedRes.status).toBe(413);
    expect(await oversizedRes.json()).toEqual({ error: 'Request payload is too large' });
    expect(oversizedRes.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);
    expect(invalidJsonRes.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);
    expect(state.prompts).toEqual([]);
  });
});

describe('import report names follow the request language', () => {
  it('names a malformed entry in Russian with the Russian fallback', async () => {
    const result = await runImportText(
      JSON.stringify([
        milk,
        { nameRu: { text: 'Сыр' }, nameEn: ['Cheese'], categoryName: 'Dairy' },
      ]),
      'Молоко\nСыр',
      'NEXT_LOCALE=ru'
    );

    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: 'Нераспознанная позиция', nameEn: '' },
        reason: 'ИИ вернул нераспознанную строку',
      },
    ]);
  });

  it('names a malformed entry in English and never invents an English product name', async () => {
    const result = await runImportText(
      JSON.stringify([milk, { nameRu: '???', nameEn: '', categoryName: 'Dairy', emoji: '' }]),
      'Молоко\n???',
      'NEXT_LOCALE=en'
    );

    expect(result.status).toBe(200);
    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: '???', nameEn: '' },
        reason: 'The AI returned an entry it could not recognise',
      },
    ]);
  });

  it('keeps a Russian product without an English name empty in English, not "Unrecognized item"', async () => {
    const result = await runImportText(
      JSON.stringify([
        milk,
        { nameRu: 'Хлеб бородинский', nameEn: '', categoryName: '', emoji: '' },
      ]),
      'Молоко\nХлеб бородинский',
      'NEXT_LOCALE=en'
    );

    expect(result.status).toBe(200);
    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: 'Хлеб бородинский', nameEn: '' },
        reason: 'The AI returned an entry it could not recognise',
      },
    ]);
    expect(JSON.stringify(result.body)).not.toContain('Unrecognized item');
  });

  it('names a malformed entry with the English fallback when the names are not strings', async () => {
    const result = await runImportText(
      JSON.stringify([
        milk,
        { nameRu: { text: 'Сыр' }, nameEn: ['Cheese'], categoryName: 'Dairy' },
      ]),
      'Молоко\nСыр',
      'NEXT_LOCALE=en'
    );

    expect(result.body.results.failed).toEqual([
      {
        product: { nameRu: 'Unrecognized item', nameEn: '' },
        reason: 'The AI returned an entry it could not recognise',
      },
    ]);
  });

  it('answers 429 with the rate-limit text in the request language', async () => {
    state.rateLimited = true;
    for (const [cookie, error] of [
      ['NEXT_LOCALE=en', 'Too many attempts. Please try again later.'],
      ['NEXT_LOCALE=ru', 'Слишком много попыток. Попробуйте позже.'],
    ] as const) {
      const response = await POST(
        new Request('http://localhost/api/lists/import-text', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ text: 'Milk', listId: 'list-b' }),
        })
      );
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error });
    }
    expect(state.prompts).toEqual([]);
  });
});

describe('import funnel recording', () => {
  it('records once when a partial import persists an item', async () => {
    state.failItem = true;
    const result = await runImport([milk, eggs]);
    expect(result.addedProductIds).toEqual(['milk']);
    expect(result.body.results.failed).toHaveLength(1);
    expect(state.record).toHaveBeenCalledOnce();
    expect(state.record).toHaveBeenCalledWith({
      type: 'ITEM_ADD',
      userId: 'user-b',
      guestId: null,
    });
  });

  it('does not record when no item persists', async () => {
    state.failItem = true;
    const result = await runImport([eggs]);
    expect(result.addedProductIds).toEqual([]);
    expect(state.record).not.toHaveBeenCalled();
  });

  it('preserves success if recording fails', async () => {
    state.record.mockRejectedValueOnce(new Error('record failed'));
    const result = await runImport([milk]);
    expect(result.status).toBe(200);
    expect(result.body.results.added).toHaveLength(1);
  });
});

describe('private catalog isolation', () => {
  it('does not expose or reuse user A’s private product for user B', async () => {
    state.products.push({
      ...catalogProduct('private-a', 'Тархун', 'Tarragon soda', 'cat-dairy'),
      isGlobal: false,
      createdById: 'user-a',
    });
    const result = await runImport(
      [
        {
          existingProductId: 'private-a',
          nameRu: 'Тархун',
          nameEn: 'Tarragon soda',
          categoryName: 'Dairy',
          emoji: '🥤',
        },
      ],
      'Тархун'
    );
    expect(result.status).toBe(200);
    expect(result.prompt).not.toContain('private-a');
    expect(result.addedProductIds).not.toContain('private-a');
    expect(state.products.at(-1)).toMatchObject({ createdById: 'user-b', isGlobal: false });
  });
});
