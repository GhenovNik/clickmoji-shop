// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from 'google-auth-library';
import { LOCALIZED_API_ERROR_HEADER, LOCALIZED_API_ERROR_VALUE } from '@/lib/api-error-source';
import {
  IMPORT_REQUEST_TTL_MS,
  newImportRequestId,
  type ImportIssue,
  type ImportLineChoice,
} from '@/lib/import-request';
import { createFakeCatalog, fakeVariant } from '@/test/fake-catalog-db';

// The route, the FR-6 table and the AI response parsing run for real; the @google/genai SDK, the
// database and the search are faked. The same flow runs against
// PostgreSQL in import-text.integration.test.ts.

const doubles = vi.hoisted(() => ({
  catalog: null as unknown as ReturnType<typeof import('@/test/fake-catalog-db').createFakeCatalog>,
  prompts: [] as string[],
  reply: (() => '[]') as (prompt: string) => string | Promise<string>,
  user: { id: 'user-b', role: 'USER' } as { id: string; role: string; isGuest?: boolean },
  rateLimited: false,
  rateChecks: 0,
  quota: vi.fn(),
  offerPendingEmoji: vi.fn(),
  record: vi.fn(),
}));

vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: doubles.record,
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        doubles.prompts.push(contents);
        return { text: await doubles.reply(contents) };
      },
    };
  },
}));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: doubles.user } }),
}));
vi.mock('@/lib/services/pending-emoji', () => ({ offerPendingEmoji: doubles.offerPendingEmoji }));
vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return {
    ...actual,
    checkRateLimit: async () => {
      doubles.rateChecks += 1;
      return doubles.rateLimited
        ? { allowed: false, remaining: 0, resetAt: Date.now() + 60_000 }
        : { allowed: true, remaining: 1, resetAt: 0 };
    },
  };
});
// The daily AI budget is covered by src/app/api/ai-daily-quota.test.ts.
vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: doubles.quota }));
vi.mock('@/lib/services/product-search', () => ({
  searchManyProducts: (input: { terms: string[]; userId: string | null }) =>
    doubles.catalog.search.searchManyProducts(input),
  visibleProductCards: (input: { ids: string[]; userId: string }) =>
    doubles.catalog.search.visibleProductCards(input),
}));
vi.mock('@/lib/prisma', () => ({
  prisma: new Proxy({}, { get: (_, key) => Reflect.get(doubles.catalog.prisma, key) }),
}));

const { POST } = await import('./route');
const { MAX_LIVE_IMPORT_BYTES_PER_USER, MAX_LIVE_IMPORTS_PER_USER } =
  await import('@/lib/services/import-request-store');

type Body = {
  requestId?: string;
  text: string;
  choices?: ImportLineChoice[];
  listId?: string;
  locale?: string;
};

async function send(
  { requestId = newImportRequestId(), locale = 'en', ...body }: Body,
  post = POST
) {
  const response = await post(
    new Request('http://localhost/api/lists/import-text', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
      body: JSON.stringify({ listId: 'list-b', requestId, ...body }),
    })
  );
  const json = await response.json();
  const unresolved: ImportIssue[] = json.results?.unresolved ?? [];
  return { status: response.status, headers: response.headers, body: json, unresolved };
}

const reply = (entries: unknown[]) => {
  doubles.reply = () => JSON.stringify(entries);
};
const items = () =>
  doubles.catalog.state.items.map(({ productId, variantId, note }) => [
    variantId ?? productId,
    note,
  ]);
const ownProducts = () =>
  doubles.catalog.state.products.filter((product) => product.createdById === 'user-b');
const kinds = (issues: ImportIssue[]) => issues.map(({ text, kind }) => [text, kind]);
const cardIds = (issue: ImportIssue) =>
  issue.cards.map((card) => card.matchedVariant?.id ?? card.id);

/** What the window sends when the person presses "this is another product" on an issue. */
const confirm = (issue: ImportIssue): ImportLineChoice => ({
  line: 0,
  ...(issue.single && { single: true }),
  ...(issue.draft && { draft: issue.draft }),
  ...(issue.addition && { note: issue.addition }),
  confirmation: {
    name: issue.name,
    rejected: [...issue.rejected, ...cardIds(issue)],
    ...(issue.draft && { draft: issue.draft }),
  },
});

const product = (id: string, name: string, nameEn: string, categoryId = 'cat-dairy') => ({
  id,
  name,
  nameEn,
  categoryId,
  isGlobal: true,
  createdById: null,
});
const tarragon = { line: 1, nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryName: 'Dairy' };

describe('Vertex import dispatch', () => {
  beforeEach(() => {
    vi.stubEnv('GOOGLE_AI_ACCESS', 'vertex-adc');
    vi.stubEnv('GCP_PROJECT_ID', 'synthetic-project');
  });

  it.each([1_000, 21_000, 40_000])('sends the first call after a %i ms claim', async (elapsed) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockImplementation(async () => {
      clock.mockReturnValue(now + 4_999);
      return 'synthetic-token';
    });
    doubles.catalog.steps.fail = (operation) => {
      if (operation === 'claim') clock.mockReturnValue(now + 4_999 + elapsed);
      return false;
    };
    doubles.reply = () => JSON.stringify([tarragon]);
    const result = await send({ text: 'тархун' });
    expect(result.status).toBe(200);
    expect(doubles.prompts).toHaveLength(1);
    expect(doubles.rateChecks).toBe(1);
  });

  it('leaves the step and hourly attempt unclaimed when login fails', async () => {
    vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockRejectedValue(new Error('synthetic'));
    const claim = vi.fn(() => false);
    doubles.catalog.steps.fail = claim;
    await send({ text: 'тархун' });
    expect(claim).not.toHaveBeenCalledWith('claim');
    expect([doubles.prompts, doubles.rateChecks]).toEqual([[], 0]);
  });
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
  doubles.catalog = createFakeCatalog();
  doubles.catalog.state.products = [
    product('milk', 'Молоко', 'Milk'),
    product('oat-milk', 'Овсяное молоко', 'Oat milk'),
    product('eggs', 'Яйца', 'Eggs'),
    product('bread', 'Хлеб белый', 'White bread', 'cat-bakery'),
    {
      ...product('apple', 'Яблоко', 'Apple'),
      variants: [fakeVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp')],
    },
  ];
  doubles.prompts = [];
  doubles.reply = () => '[]';
  doubles.user = { id: 'user-b', role: 'USER' };
  doubles.rateLimited = false;
  doubles.rateChecks = 0;
  doubles.quota.mockReset().mockResolvedValue(null);
  doubles.offerPendingEmoji
    .mockReset()
    .mockResolvedValue({ scope: 'batch-scope', available: true, reason: null });
  doubles.record.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function expectNoAiCall() {
  expect(doubles.prompts).toEqual([]);
  expect(doubles.quota).not.toHaveBeenCalled();
  expect(doubles.rateChecks).toBe(0);
}

describe('FR-6 for the import: lines without an AI call', () => {
  it('2: adds single exact cards and variants with their notes', async () => {
    const result = await send({
      text: '- МОЛОКО 2 л\nяйца 10 шт (мелкие)\nханикрисп яблоко\nmanzana',
    });
    expect(result.status).toBe(200);
    expect(items()).toEqual([
      ['milk', '2 л'],
      ['eggs', '10 шт, мелкие'],
      ['honeycrisp', null],
      ['apple', null],
    ]);
    expect(result.body.results.added[2]).toEqual({
      id: 'apple',
      name: 'Apple (Honeycrisp)',
      category: 'Dairy',
    });
    expect(result.unresolved).toEqual([]);
    expectNoAiCall();
  });

  it('lines with one text and different choices are told apart by their number', async () => {
    const pick = { productId: 'oat-milk', variantId: null };
    const result = await send({
      text: 'овсяное\nовсяное\nовсяное',
      choices: [
        { line: 0, note: '1 л', pick },
        { line: 2, note: '2 л' },
      ],
    });
    expect(items()).toEqual([['oat-milk', 'овсяное, 1 л']]);
    expect(result.unresolved.map(({ line, addition }) => [line, addition])).toEqual([
      [1, ''],
      [2, '2 л'],
    ]);
  });

  it('1: a failed search of one line writes nothing at all', async () => {
    doubles.catalog.state.failSearch = (term) => term === 'Яйца';
    const result = await send({ text: 'молоко\nяйца' });
    expect(result.status).toBe(503);
    expect(result.body.code).toBe('IMPORT_SEARCH_FAILED');
    expect(result.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);
    expect(items()).toEqual([]);
    expectNoAiCall();
  });

  it('1: a failed search of one part of a composite line writes nothing at all', async () => {
    doubles.catalog.state.failSearch = (term) => term === 'Тархун';
    const result = await send({ text: 'яйца\nмолоко, тархун' });
    expect(result.status).toBe(503);
    expect(items()).toEqual([]);
    expectNoAiCall();
  });

  it('3: several exact cards wait for a choice; taking one adds it', async () => {
    doubles.catalog.state.products.push(product('milk-2', 'Молоко', 'Milk'));
    const { unresolved } = await send({ text: 'молоко 2 л' });
    expect(kinds(unresolved)).toEqual([['молоко 2 л', 'exact']]);
    expect(cardIds(unresolved[0])).toEqual(['milk', 'milk-2']);
    expect(items()).toEqual([]);

    const pick = { productId: 'milk-2', variantId: null };
    await send({ text: 'молоко 2 л', choices: [{ line: 0, pick }] });
    expect(items()).toEqual([['milk-2', '2 л']]);
    expectNoAiCall();
  });

  it('3: a confirmation cannot reject exact cards', async () => {
    doubles.catalog.state.products.push(product('milk-2', 'Молоко', 'Milk'));
    const confirmation = { name: 'молоко', rejected: ['milk', 'milk-2'] };
    const { unresolved } = await send({ text: 'молоко', choices: [{ line: 0, confirmation }] });
    expect(kinds(unresolved)).toEqual([['молоко', 'exact']]);
    expectNoAiCall();
  });

  it('5: similar cards wait for a choice', async () => {
    const { unresolved } = await send({ text: 'хлеб\nмолоко' });
    expect(kinds(unresolved)).toEqual([['хлеб', 'similar']]);
    expect(cardIds(unresolved[0])).toEqual(['bread']);
    expect(items()).toEqual([['milk', null]]);
    expectNoAiCall();
  });

  it('8: a draft without its confirmation waits', async () => {
    const draft = { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryId: 'cat-dairy' };
    const { unresolved } = await send({
      text: 'тархун',
      choices: [{ line: 0, draft, confirmation: { name: 'тархун', rejected: [] } }],
    });
    expect(unresolved).toMatchObject([{ kind: 'new', draft, category: 'Dairy' }]);
    expect(ownProducts()).toEqual([]);
    expectNoAiCall();
  });

  it.each([
    ['a category that does not exist', { categoryId: 'gone' }, 200],
    ['an empty name', { nameRu: ' ' }, 400],
    ['a name over the limit', { nameEn: 'a'.repeat(121) }, 400],
  ])('creates nothing from a draft with %s', async (_name, wrong, status) => {
    const draft = {
      nameRu: 'Тархун',
      nameEn: 'Tarragon soda',
      categoryId: 'cat-dairy',
      ...wrong,
    };
    const confirmation = { name: 'тархун', rejected: [], draft };
    const result = await send({ text: 'тархун', choices: [{ line: 0, draft, confirmation }] });
    expect(result.status).toBe(status);
    expect(ownProducts()).toEqual([]);
    expect(items()).toEqual([]);
    expectNoAiCall();
  });

  it('refuses a list of another user before it reads or writes anything', async () => {
    doubles.catalog.state.lists.push({ id: 'list-a', name: 'Чужой', userId: 'user-a' });
    expect((await send({ text: 'молоко', listId: 'list-a' })).status).toBe(404);
    expect(doubles.catalog.state.searched).toEqual([]);
    expect(doubles.catalog.steps.rows.size).toBe(0);
    expect(items()).toEqual([]);
  });

  it('does not take a card of another user', async () => {
    doubles.catalog.state.products.push({
      ...product('secret', 'Тархун', 'Tarragon'),
      isGlobal: false,
      createdById: 'user-a',
    });
    const pick = { productId: 'secret', variantId: null };
    const result = await send({ text: 'тархун', choices: [{ line: 0, pick }] });
    expect(JSON.stringify(result.body)).not.toContain('secret');
    expect(doubles.prompts[0]).not.toContain('secret');
    expect(items()).toEqual([]);
  });
});

describe('FR-6 rule 4a: a composite line', () => {
  it('adds every part when each has exactly one exact card', async () => {
    const result = await send({ text: 'молоко; яйца 2 шт' });
    expect(result.unresolved).toEqual([]);
    expect(items()).toEqual([
      ['milk', null],
      ['eggs', '2 шт'],
    ]);
    expectNoAiCall();
  });

  it.each([
    ['a part without a card', 'молоко, тархун'],
    ['a part with a similar card', 'молоко, хлеб'],
    ['a part with several exact cards', 'яйца, сметана'],
  ])('asks one or several for %s, with 0 records and 0 calls', async (_name, text) => {
    doubles.catalog.state.products.push(
      product('cream-1', 'Сметана', 'Sour cream'),
      product('cream-2', 'Сметана', 'Sour cream')
    );
    const { unresolved } = await send({ text });
    expect(unresolved).toMatchObject([{ text, kind: 'split', parts: text.split(', ') }]);
    expect(items()).toEqual([]);
    expectNoAiCall();
  });

  it('sends the line to one parse when neither it nor its parts have cards', async () => {
    reply([
      tarragon,
      { line: 1, nameRu: 'Лимонад', nameEn: 'Lemonade', categoryName: 'Dairy', note: '2 шт' },
    ]);
    const { unresolved } = await send({ text: 'тархун, лимонад 2 шт' });
    expect(doubles.prompts).toHaveLength(1);
    expect(unresolved).toMatchObject([
      { text: 'тархун, лимонад 2 шт', single: true, kind: 'new', draft: { nameRu: 'Тархун' } },
      {
        text: 'тархун, лимонад 2 шт',
        note: 'тархун, лимонад 2 шт',
        kind: 'new',
        draft: { nameRu: 'Лимонад' },
      },
    ]);
    expect(items()).toEqual([]);
  });

  it('"these are different products": the parts go through the table as lines, also repeated', async () => {
    const { unresolved } = await send({ text: 'молоко, тархун' });
    reply([tarragon]);
    const again = { requestId: newImportRequestId(), text: unresolved[0].parts!.join('\n') };
    const first = await send(again);
    const second = await send(again);
    expect(second.body).toEqual(first.body);
    expect(first.unresolved).toMatchObject([{ text: 'тархун', kind: 'new' }]);
    expect(items()).toEqual([['milk', null]]);
    expect(ownProducts()).toEqual([]);
    expect(doubles.prompts).toHaveLength(1);
  });

  it('"this is one product": it is parsed whole, and created only after a confirmation', async () => {
    const text = 'молоко, топлёное';
    reply([{ line: 1, nameRu: 'Топлёное молоко', nameEn: 'Baked milk', categoryName: 'Dairy' }]);
    const asOne = {
      requestId: newImportRequestId(),
      text,
      choices: [{ line: 0, single: true as const }],
    };
    const first = await send(asOne);
    expect((await send(asOne)).body).toEqual(first.body);
    expect(doubles.prompts).toHaveLength(1);
    expect(first.unresolved).toMatchObject([{ text, single: true, draft: expect.anything() }]);
    expect(ownProducts()).toEqual([]);
    expect(items()).toEqual([]);

    // Still no confirmation: the draft alone creates nothing.
    const { draft } = first.unresolved[0];
    await send({ text, choices: [{ line: 0, single: true, draft }] });
    expect(ownProducts()).toEqual([]);

    const create = {
      requestId: newImportRequestId(),
      text,
      choices: [confirm(first.unresolved[0])],
    };
    const created = await send(create);
    expect((await send(create)).body).toEqual(created.body);
    expect(ownProducts()).toHaveLength(1);
    expect(items()).toHaveLength(1);
    expect(doubles.prompts).toHaveLength(1);
  });
});

describe('FR-6 for the import: lines for the AI', () => {
  it('6: one call for all unmatched lines, without the matched ones, and only drafts', async () => {
    reply([
      { ...tarragon, note: 'холодный' },
      { line: 2, nameRu: 'Сметана', nameEn: 'Sour cream', categoryName: 'Dairy', note: '20%' },
    ]);
    const result = await send({ text: 'молоко\nтархун 2 л\nяйца\nсметана 20%' });
    expect(doubles.prompts).toHaveLength(1);
    const lines = doubles.prompts[0].split('"""')[1].trim();
    expect(lines).toBe('1. тархун 2 л\n2. сметана 20%');
    expect(items()).toEqual([
      ['milk', null],
      ['eggs', null],
    ]);
    expect(result.unresolved).toMatchObject([
      { line: 1, text: 'тархун 2 л', kind: 'new', note: '2 л, холодный', category: 'Dairy' },
      { line: 3, text: 'сметана 20%', kind: 'new', note: '20%' },
    ]);
    expect(result.unresolved[0]).not.toHaveProperty('emoji');
    expect(ownProducts()).toEqual([]);
  });

  it('9: creates the confirmed drafts privately, without an emoji and without a second call', async () => {
    reply([tarragon]);
    const { unresolved } = await send({ text: 'тархун 2 л' });
    const result = await send({ text: 'тархун 2 л', choices: [confirm(unresolved[0])] });
    expect(doubles.prompts).toHaveLength(1);
    expect(ownProducts()).toMatchObject([
      { name: 'Тархун', nameEn: 'Tarragon soda', emoji: '', isGlobal: false },
    ]);
    const [created] = ownProducts();
    expect(items()).toEqual([[created.id, '2 л']]);
    const row = { id: created.id, name: 'Tarragon soda', category: 'Dairy', note: '2 л' };
    expect(result.body.results).toEqual({
      added: [row],
      created: [row],
      unresolved: [],
      emojiOffer: { scope: 'batch-scope', available: true, reason: null },
    });
    expect(doubles.offerPendingEmoji).toHaveBeenCalledExactlyOnceWith(
      'user-b',
      [created.id],
      'list-b'
    );
  });

  it('4: a draft the AI renamed into an existing product is a choice, never added', async () => {
    reply([{ line: 1, nameRu: 'Молоко', nameEn: 'Milk', categoryName: 'Dairy' }]);
    const { unresolved } = await send({ text: 'молочко' });
    expect(unresolved).toMatchObject([{ kind: 'exact', draft: { nameRu: 'Молоко' } }]);
    expect(cardIds(unresolved[0])).toEqual(['milk']);
    const forced = await send({ text: 'молочко', choices: [confirm(unresolved[0])] });
    expect(forced.unresolved).toMatchObject([{ kind: 'exact' }]);
    expect(items()).toEqual([]);
    expect(ownProducts()).toEqual([]);
  });

  it('5: a catalogue product the AI points at is only a suggestion', async () => {
    reply([
      {
        line: 1,
        existingProductId: 'bread',
        nameRu: 'Буханка',
        nameEn: 'Loaf',
        categoryName: 'Bread & Bakery',
      },
    ]);
    const { unresolved } = await send({ text: 'буханка' });
    expect(unresolved).toMatchObject([{ kind: 'similar', draft: { nameRu: 'Буханка' } }]);
    expect(cardIds(unresolved[0])).toEqual(['bread']);
    expect(items()).toEqual([]);

    await send({ text: 'буханка', choices: [confirm(unresolved[0])] });
    expect(ownProducts()).toMatchObject([{ name: 'Буханка' }]);
    expect(doubles.prompts).toHaveLength(1);
  });

  it('ignores an id the model was not shown', async () => {
    doubles.catalog.state.products.push({
      ...product('secret', 'Секрет', 'Secret'),
      isGlobal: false,
      createdById: 'user-a',
    });
    reply([{ ...tarragon, existingProductId: 'secret' }]);
    const result = await send({ text: 'тархун' });
    expect(result.unresolved).toMatchObject([{ kind: 'new', cards: [] }]);
    expect(JSON.stringify(result.body)).not.toContain('secret');
  });

  it('7: after a rejection the AI is asked without the rejected product', async () => {
    const { unresolved } = await send({ text: 'хлеб' });
    reply([
      { line: 1, nameRu: 'Хлеб', nameEn: 'Bread', categoryName: 'Bread & Bakery', emoji: '🍞' },
    ]);
    const second = await send({ text: 'хлеб', choices: [confirm(unresolved[0])] });
    expect(doubles.prompts).toHaveLength(1);
    expect(doubles.prompts[0]).not.toContain('- bread |');
    expect(second.unresolved).toMatchObject([
      { kind: 'new', rejected: ['bread'], draft: { nameRu: 'Хлеб' } },
    ]);
    expect(ownProducts()).toEqual([]);

    await send({ text: 'хлеб', choices: [confirm(second.unresolved[0])] });
    expect(ownProducts()).toMatchObject([{ name: 'Хлеб' }]);
  });

  it('keeps a line the AI said nothing usable about', async () => {
    reply([
      { line: 1, nameRu: { text: 'Сыр' }, nameEn: 'Cheese', categoryName: 'Dairy' },
      'just a string',
      { line: 2, nameRu: 'Тархун', nameEn: 'Tarragon', categoryName: 'Nowhere' },
      { line: 9, nameRu: 'Лишнее', nameEn: 'Extra', categoryName: 'Dairy' },
    ]);
    const { unresolved } = await send({ text: 'абв\nтархун\nгде' });
    expect(kinds(unresolved)).toEqual([
      ['абв', 'unrecognized'],
      ['тархун', 'unrecognized'],
      ['где', 'unrecognized'],
    ]);
  });

  it('creates one product for two confirmed drafts with one name', async () => {
    const draft = { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryId: 'cat-dairy' };
    const choice = (line: number): ImportLineChoice => ({
      line,
      draft,
      confirmation: { name: 'тархун', rejected: [], draft },
    });
    await send({ text: 'тархун 1 л\nтархун 2 л', choices: [choice(0), choice(1)] });
    expect(ownProducts()).toHaveLength(1);
    expect(items().map(([, note]) => note)).toEqual(['1 л', '2 л']);
  });

  it('imports confirmed products past ten and reuses existing cards', async () => {
    doubles.catalog.state.users[0].createdProductsCount = 9;
    const choice = (line: number, name: string): ImportLineChoice => {
      const draft = { nameRu: name, nameEn: name, categoryId: 'cat-dairy' };
      return { line, draft, confirmation: { name, rejected: [], draft } };
    };
    const { unresolved } = await send({
      text: 'тархун\nситро\nмолоко',
      choices: [choice(0, 'тархун'), choice(1, 'ситро')],
    });
    expect(unresolved).toEqual([]);
    expect(ownProducts()).toHaveLength(2);
    expect(items()).toHaveLength(3);
    expect(doubles.catalog.state.users[0].createdProductsCount).toBe(11);
  });

  it('writes nothing when one insert fails', async () => {
    doubles.catalog.state.failItem = (id) => id === 'eggs';
    expect((await send({ text: 'молоко\nяйца' })).status).toBe(500);
    expect(items()).toEqual([]);
    expect(doubles.record).not.toHaveBeenCalled();
  });
});

describe('FR-10: what a step has done is known to every instance', () => {
  const unknown = 'It is not known whether the recognition finished';
  const failed = 'Could not recognize the list. Please try again later.';
  const mixed = () => ({ requestId: newImportRequestId(), text: 'молоко 2 л\nтархун' });
  const milkRow = [['milk', '2 л']];
  const steps = () => doubles.catalog.steps;
  /** Starts of a write, also of one that adds nothing. */
  const writes = () => vi.spyOn(doubles.catalog.prisma.importRequest, 'createMany');
  const atTime = async <T>(now: number, run: () => Promise<T>) => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      return await run();
    } finally {
      vi.useRealTimers();
    }
  };
  const loseParse = () => {
    doubles.reply = () => {
      throw new Error('socket closed');
    };
  };
  /** Holds the provider until the test answers for it. */
  const holdProvider = () => {
    let answer!: (entries: unknown[]) => void;
    const called = new Promise<void>((started) => {
      doubles.reply = () => {
        started();
        return new Promise((resolve) => (answer = (value) => resolve(JSON.stringify(value))));
      };
    });
    return { called, answer: (entries: unknown[]) => answer(entries) };
  };

  // Redis is configured here, and any use of it would be seen.
  beforeEach(() => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in this test')));
  });
  afterEach(() => expect(fetch).not.toHaveBeenCalled());

  it.each([
    ['ru', 'Не удалось распознать список. Попробуйте ещё раз позже.'],
    ['en', failed],
    ['es', 'No se pudo reconocer la lista. Inténtalo de nuevo más tarde.'],
  ])('a Gemini 400 is a localized %s service error, not an empty report', async (locale, error) => {
    doubles.reply = () => {
      throw Object.assign(new Error('synthetic provider details'), { status: 400 });
    };
    const result = await send({ text: 'тархун', locale });
    expect(result.status).toBe(503);
    expect(result.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);
    expect(result.body).toEqual({ code: 'IMPORT_AI_FAILED', error });
    expect(items()).toEqual([]);
    expect(doubles.prompts).toHaveLength(1);
  });

  it.each([
    ['', 'es-MX, en;q=0.7', 'No se pudo reconocer la lista. Inténtalo de nuevo más tarde.'],
    ['NEXT_LOCALE=en', 'es-ES', failed],
    ['', 'es;q=0, en', failed],
  ])('chooses the recognition error for %s and %s', async (cookie, languages, error) => {
    loseParse();
    const response = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'accept-language': languages },
        body: JSON.stringify({ listId: 'list-b', text: 'тархун', requestId: newImportRequestId() }),
      })
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: 'IMPORT_AI_FAILED', error });
  });

  describe.each([
    ['the same instance', async () => POST],
    [
      'another instance',
      async () => {
        vi.resetModules();
        const other = (await import('./route')).POST;
        expect(other).not.toBe(POST);
        return other;
      },
    ],
  ])('repeated on %s', (_name, instance) => {
    let again: typeof POST;
    beforeEach(async () => {
      again = await instance();
    });

    it('admission: a step older than 24 h is refused, with its row and after the cleanup', async () => {
      const request = { requestId: newImportRequestId(), text: 'молоко' };
      await send(request);
      const start = Date.now();
      for (const age of [IMPORT_REQUEST_TTL_MS + 1_000, 2 * IMPORT_REQUEST_TTL_MS + 1_000]) {
        await atTime(start + age, async () => {
          const late = await send(request, again);
          expect([late.status, late.body.code]).toEqual([409, 'IMPORT_EXPIRED']);
          expect(items()).toEqual([['milk', null]]);
          expect(steps().rows.size).toBe(1);
          if (age < 2 * IMPORT_REQUEST_TTL_MS) return;
          // A new import passes and removes the expired row; the old step stays refused.
          expect((await send({ text: 'яйца' }, again)).status).toBe(200);
          expect([...steps().rows.keys()].join()).not.toContain(request.requestId);
          expect((await send(request, again)).body.code).toBe('IMPORT_EXPIRED');
        });
      }
      expect(items()).toEqual([
        ['milk', null],
        ['eggs', null],
      ]);
      expectNoAiCall();
    });

    describe('admission: the same id with one difference', () => {
      const draft = { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryId: 'cat-dairy' };
      const confirmed = { name: 'тархун', rejected: ['oat-milk'], draft };
      const base = (): Body => ({
        requestId: newImportRequestId(),
        text: 'молоко\nтархун',
        choices: [
          { line: 0, pick: { productId: 'milk', variantId: null }, note: '1 л' },
          { line: 1, draft, confirmation: confirmed },
        ],
      });
      const [first, second] = base().choices!;
      const withDraft = (change: Partial<typeof draft>) => {
        const other = { ...draft, ...change };
        return { choices: [first, { ...second, draft: other }] };
      };
      const differences: Array<[string, Partial<Body>]> = [
        ['the list', { listId: 'list-2' }],
        ['a line', { text: 'молоко\nкефир' }],
        ['one more line', { text: 'молоко\nтархун\nяйца' }],
        [
          'the card',
          { choices: [{ ...first, pick: { productId: 'eggs', variantId: null } }, second] },
        ],
        ['"one product"', { choices: [first, { ...second, single: true }] }],
        ['the note', { choices: [{ ...first, note: '2 л' }, second] }],
        [
          'the confirmed name',
          { choices: [first, { ...second, confirmation: { ...confirmed, name: 'эстрагон' } }] },
        ],
        [
          'the rejected cards',
          { choices: [first, { ...second, confirmation: { ...confirmed, rejected: [] } }] },
        ],
        ['the Russian name of the draft', withDraft({ nameRu: 'Эстрагон' })],
        ['the English name of the draft', withDraft({ nameEn: 'Estragon' })],
        ['the category of the draft', withDraft({ categoryId: 'cat-bakery' })],
      ];

      it.each(differences)('%s', async (_difference, change) => {
        doubles.catalog.state.lists.push({ id: 'list-2', name: 'Дача', userId: 'user-b' });
        const request = base();
        const answer = await send(request);
        expect(answer.body.results.added).toHaveLength(2);
        const searched = doubles.catalog.state.searched.length;
        const write = writes();
        const other = await send({ ...request, ...change }, again);
        expect([other.status, other.body.code]).toEqual([409, 'IMPORT_REUSED']);
        expect(doubles.catalog.state.searched).toHaveLength(searched);
        expect((await send(request, again)).body).toEqual(answer.body);
        expect(write).not.toHaveBeenCalled();

        // At the same time: one of them writes, the other is refused.
        const both = base();
        const rows = items().length;
        const results = await Promise.all([send(both), send({ ...both, ...change }, again)]);
        expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
        const { added } = results.find(({ status }) => status === 200)!.body.results;
        expect(items()).toHaveLength(rows + added.length);
        expectNoAiCall();
      });
    });

    it.each([
      ['the number of steps', MAX_LIVE_IMPORTS_PER_USER, null],
      ['the size of what is stored', 1, 'x'.repeat(MAX_LIVE_IMPORT_BYTES_PER_USER)],
    ])('admission: %s is limited for new steps only', async (_limit, count, response) => {
      const known = { requestId: newImportRequestId(), text: 'молоко' };
      const first = await send(known);
      const [row] = steps().rows.values();
      for (let n = 0; n < count; n += 1) {
        steps().rows.set(`user-b:${n}`, { ...row, requestId: `${n}`, response });
      }
      const searched = doubles.catalog.state.searched.length;
      const refused = await send({ text: 'яйца\nтархун' }, again);
      expect([refused.status, refused.body]).toEqual([
        429,
        { error: 'Too many attempts. Please try again later.' },
      ]);
      expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(refused.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);
      expect(doubles.catalog.state.searched).toHaveLength(searched);
      expect((await send(known, again)).body).toEqual(first.body);
      expect(items()).toEqual([['milk', null]]);
      expectNoAiCall();

      doubles.user = { id: 'user-c', role: 'USER' };
      doubles.catalog.state.lists.push({ id: 'list-c', name: 'Покупки', userId: 'user-c' });
      expect((await send({ text: 'яйца', listId: 'list-c' }, again)).status).toBe(200);

      // Expired rows are not counted, even before they are removed.
      doubles.user = { id: 'user-b', role: 'USER' };
      for (const stored of steps().rows.values()) stored.expiresAt = new Date(Date.now() - 1);
      expect((await send({ text: 'яйца' }, again)).status).toBe(200);
    });

    it('search: after an error the step starts anew', async () => {
      reply([tarragon]);
      doubles.catalog.state.failSearch = () => true;
      const request = mixed();
      const failed = await send(request);
      expect([failed.status, failed.body.code]).toEqual([503, 'IMPORT_SEARCH_FAILED']);
      expect([items(), steps().rows.size]).toEqual([[], 0]);
      expectNoAiCall();
      doubles.catalog.state.failSearch = () => false;
      expect((await send(request, again)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect(items()).toEqual(milkRow);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('write: a failure leaves nothing, for a concurrent copy too; a repeat writes once', async () => {
      reply([tarragon]);
      doubles.catalog.state.failItem = () => true;
      const request = mixed();
      const failed = await Promise.all([send(request), send(request, again)]);
      expect(failed.map(({ status }) => status)).toEqual([500, 500]);
      expect([items(), ownProducts(), steps().rows.size]).toEqual([[], [], 0]);
      expectNoAiCall();

      doubles.catalog.state.failItem = () => false;
      const copies = await Promise.all([send(request), send(request, again)]);
      for (const { status, body } of copies) {
        expect([status, body.results.added.length]).toEqual([200, 1]);
      }
      expect(items()).toEqual(milkRow);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('write done, but the answer of the database is lost: the import goes on', async () => {
      reply([tarragon]);
      const { $transaction } = doubles.catalog.prisma;
      vi.spyOn(doubles.catalog.prisma, '$transaction').mockImplementationOnce(async (run) => {
        await $transaction(run);
        throw new Error('connection lost');
      });
      const request = mixed();
      const first = await send(request);
      expect([first.status, first.body.results.added.length]).toEqual([200, 1]);
      expect((await send(request, again)).body).toEqual(first.body);
      expect(items()).toEqual(milkRow);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('write done, then a break before the AI call: one call and no write', async () => {
      reply([tarragon]);
      // The first copy never gets further than this, like a process that was stopped.
      doubles.quota.mockImplementationOnce(() => new Promise(() => undefined));
      const request = mixed();
      void send(request);
      await vi.waitFor(() => expect(doubles.quota).toHaveBeenCalled());
      expect(items()).toEqual(milkRow);
      doubles.catalog.state.items = [];
      const write = writes();
      const repeat = await send(request, again);
      expect(repeat.body.results.added).toMatchObject([{ id: 'milk', note: '2 л' }]);
      expect(repeat.unresolved).toMatchObject([{ text: 'тархун', kind: 'new' }]);
      expect((await send(request, again)).body).toEqual(repeat.body);
      expect(write).not.toHaveBeenCalled();
      expect(items()).toEqual([]);
      expect(doubles.prompts).toHaveLength(1);
    });

    it.each([
      ['the hourly limit', () => (doubles.rateLimited = true)],
      [
        'the daily quota',
        () =>
          doubles.quota.mockImplementation(async () =>
            Response.json({ error: 'used up' }, { status: 429 })
          ),
      ],
      [
        'the monthly budget',
        () =>
          doubles.quota.mockImplementation(async () =>
            Response.json({ error: 'paused' }, { status: 503 })
          ),
      ],
      ['a claim that the database did not take', () => (steps().fail = (op) => op === 'claim')],
    ])('before the provider: refused by %s', async (_refusal, refuse) => {
      reply([tarragon]);
      refuse();
      const request = mixed();
      const first = await send(request);
      const write = writes();
      doubles.catalog.state.items = [];
      for (const { status, body, unresolved } of [first, await send(request, again)]) {
        expect(status).toBe(200);
        expect(body.results.added).toMatchObject([{ id: 'milk', note: '2 л' }]);
        expect(unresolved).toMatchObject([{ text: 'тархун', kind: 'unavailable' }]);
      }
      expect(doubles.prompts).toEqual([]);

      doubles.rateLimited = false;
      doubles.quota.mockResolvedValue(null);
      steps().fail = () => false;
      const lifted = await send(request, again);
      expect(lifted.body.results.added).toEqual(first.body.results.added);
      expect(lifted.unresolved).toMatchObject([{ text: 'тархун', kind: 'new' }]);
      expect((await send(request, again)).body).toEqual(lifted.body);
      expect(doubles.prompts).toHaveLength(1);
      expect(write).not.toHaveBeenCalled();
      expect(items()).toEqual([]);
    });

    describe.each([
      ['a mixed list', 'молоко 2 л\nтархун', 1],
      ['a list without a match', 'тархун', 0],
    ])('provider: %s', (_list, text, added) => {
      it.each([
        ['400', () => Object.assign(new Error('synthetic'), { status: 400 })],
        ['503', () => Object.assign(new Error('synthetic'), { status: 503 })],
        ['504', () => Object.assign(new Error('synthetic'), { status: 504 })],
        ['a timeout', () => new DOMException('synthetic', 'TimeoutError')],
        ['a broken connection', () => new TypeError('fetch failed')],
        // Not paid for, but the call was started and there is no result all the same.
        ['a refused key', () => Object.assign(new Error('synthetic'), { status: 403 })],
      ])('one request and the same unknown outcome after %s', async (_error, error) => {
        doubles.reply = () => {
          throw error();
        };
        const request = { requestId: newImportRequestId(), text };
        const first = await send(request);
        if (added) {
          expect(first.status).toBe(200);
          expect(first.body.results.added).toHaveLength(added);
          expect(first.unresolved).toMatchObject([
            { text: 'тархун', kind: 'unknown', message: unknown },
          ]);
        } else {
          expect(first.status).toBe(503);
          expect(first.body).toEqual({ code: 'IMPORT_AI_FAILED', error: failed });
        }
        // The provider is healthy again, and still only a new step may ask it.
        reply([tarragon]);
        for (const copy of [await send(request, again), await send(request, again)]) {
          expect(copy.status).toBe(first.status);
          expect(copy.body).toEqual(first.body);
        }
        expect(doubles.prompts).toHaveLength(1);
        const retry = await send({ text: 'тархун' }, again);
        expect(retry.status).toBe(200);
        expect(retry.unresolved).toMatchObject([{ kind: 'new' }]);
        expect(doubles.prompts).toHaveLength(2);
      });
    });

    it('logs the provider status but never an echoed prompt or key', async () => {
      doubles.reply = (prompt) => {
        const message = `Invalid argument: ${prompt} key=synthetic-google-genai-key-for-tests`;
        throw new Error(
          JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message } })
        );
      };
      const result = await send({ text: 'тархун' });
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ code: 'IMPORT_AI_FAILED', error: failed });
      expect(console.error).toHaveBeenCalledWith('Import AI call ended without a result:', {
        code: '400',
        status: 'INVALID_ARGUMENT',
        message: '[redacted]',
      });
      const logs = JSON.stringify(vi.mocked(console.error).mock.calls);
      expect(logs).not.toContain('тархун');
      expect(logs).not.toContain('synthetic-google-genai-key-for-tests');
    });

    it('provider: a refusal that is never paid for is tried again in the same step', async () => {
      doubles.reply = () => {
        if (doubles.prompts.length > 1) return JSON.stringify([tarragon]);
        throw Object.assign(new Error('synthetic'), { status: 429 });
      };
      const request = mixed();
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind: 'new' }]);
      expect((await send(request, again)).body).toEqual(first.body);
      expect(doubles.prompts).toHaveLength(2);
    });

    it('a claim whose commit got no answer: both the first copy and the repeat say unknown', async () => {
      const { $transaction } = doubles.catalog.prisma;
      vi.spyOn(doubles.catalog.prisma, '$transaction')
        .mockImplementationOnce($transaction)
        .mockImplementationOnce(async (run) => {
          await $transaction(run);
          throw new Error('connection lost');
        });
      const request = mixed();
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
      expect((await send(request, again)).body).toEqual(first.body);
      expect(doubles.prompts).toEqual([]);
    });

    it('a result that could neither be saved nor shown is unknown for every copy', async () => {
      reply([tarragon]);
      steps().fail = (operation) => operation === 'parse';
      const { searchManyProducts } = doubles.catalog.search;
      vi.spyOn(doubles.catalog.search, 'searchManyProducts')
        .mockImplementationOnce(searchManyProducts)
        .mockImplementationOnce(searchManyProducts)
        .mockRejectedValueOnce(new Error('search failed'));
      const request = { requestId: newImportRequestId(), text: 'тархун' };
      const first = await send(request);
      expect(first.status).toBe(503);
      expect(first.body).toEqual({ code: 'IMPORT_AI_UNKNOWN', error: unknown });
      steps().fail = () => false;
      expect((await send(request, again)).body).toEqual(first.body);
      expect(doubles.prompts).toHaveLength(1);
    });

    // With the test of a Gemini 400 above: the two messages that were Spanish before the interface was
    // (#229) keep their wording, and now the rest of the import answers in Spanish as well.
    it('answers an unknown outcome in Spanish', async () => {
      steps().fail = (operation) => operation === 'parse';
      loseParse();
      const first = await send({ text: 'тархун', locale: 'es' });
      expect(first.status).toBe(503);
      expect(first.body).toEqual({
        code: 'IMPORT_AI_UNKNOWN',
        error: 'No se sabe si se terminó de reconocer la lista.',
      });
      expect((await send({ text: ' ', locale: 'es' })).body).toEqual({
        error: 'Introduce el texto de la lista',
      });
    });

    it('does not confirm an AI-only failure if its outcome could not be saved', async () => {
      const request = { requestId: newImportRequestId(), text: 'тархун' };
      steps().fail = (operation) => operation === 'parse';
      loseParse();
      const first = await send(request);
      expect(first.status).toBe(503);
      expect(first.body).toEqual({ code: 'IMPORT_AI_UNKNOWN', error: unknown });
      steps().fail = () => false;
      expect((await send(request, again)).body).toEqual(first.body);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('a competing claim is not a terminal AI-only failure', async () => {
      const request = { requestId: newImportRequestId(), text: 'тархун' };
      const provider = holdProvider();
      // Pause the first copy before its claim until the other one has taken it.
      doubles.quota.mockImplementationOnce(async () => {
        await provider.called;
        return null;
      });
      const late = send(request, again);
      await vi.waitFor(() => expect(doubles.quota).toHaveBeenCalledTimes(1));
      const owner = send(request);
      const copy = await late;
      provider.answer([tarragon]);
      const result = await owner;
      expect(copy.status).toBe(503);
      expect(copy.body).toEqual({ code: 'IMPORT_AI_UNKNOWN', error: unknown });
      expect(result.unresolved).toMatchObject([{ kind: 'new' }]);
      expect((await send(request, again)).body).toEqual(result.body);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('a failure before the provider leaves the step unclaimed and the hourly limit untouched', async () => {
      vi.stubEnv('GOOGLE_TEXT_MODEL', 'not-a-model');
      const request = mixed();
      expect((await send(request)).unresolved).toMatchObject([{ kind: 'unavailable' }]);
      expect([doubles.prompts, doubles.rateChecks]).toEqual([[], 0]);
      vi.stubEnv('GOOGLE_TEXT_MODEL', undefined);
      reply([tarragon]);
      expect((await send(request, again)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect([doubles.prompts.length, doubles.rateChecks]).toEqual([1, 1]);
    });

    it('a step takes one unit of the hourly limit, whatever its copies and refusals', async () => {
      reply([tarragon]);
      const request = mixed();
      doubles.quota.mockResolvedValueOnce(Response.json({ error: 'used up' }, { status: 429 }));
      expect((await send(request)).unresolved).toMatchObject([{ kind: 'unavailable' }]);
      // Both copies have passed the quota before one of them goes on.
      let arrived = 0;
      doubles.quota.mockImplementation(async () => {
        arrived += 1;
        await vi.waitFor(() => expect(arrived).toBeGreaterThan(1));
        return null;
      });
      await Promise.all([send(request), send(request, again)]);
      expect((await send(request, again)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect([doubles.prompts.length, doubles.rateChecks]).toEqual([1, 1]);
    });

    it('provider: a break after sending stays unknown until a new step', async () => {
      loseParse();
      const request = mixed();
      const first = await send(request);
      doubles.catalog.state.items = [];
      const write = writes();
      for (const { status, body, unresolved } of [first, await send(request, again)]) {
        expect([status, body.results.added.length]).toEqual([200, 1]);
        expect(unresolved).toMatchObject([{ text: 'тархун', kind: 'unknown', message: unknown }]);
      }
      expect(doubles.prompts).toHaveLength(1);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();

      // "Parse again" is a new step for the remaining line only.
      reply([tarragon]);
      const anew = await send({ text: 'тархун' }, again);
      expect(anew.unresolved).toMatchObject([{ kind: 'new' }]);
      expect(doubles.prompts).toHaveLength(2);
      expect(items()).toEqual([]);
    });

    it('after the provider: a saved result whose answer was not saved is shown again', async () => {
      reply([tarragon]);
      steps().fail = (operation) => operation === 'response';
      const request = mixed();
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind: 'new' }]);
      doubles.catalog.state.items = [];
      const write = writes();
      expect((await send(request, again)).body).toEqual(first.body);
      steps().fail = () => false;
      expect((await send(request, again)).body).toEqual(first.body);
      expect((await send(request, again)).body).toEqual(first.body);
      expect(write).not.toHaveBeenCalled();
      expect(items()).toEqual([]);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('after the provider: a result that cannot be saved is shown once, then unknown', async () => {
      reply([tarragon]);
      steps().fail = (operation) => operation === 'parse';
      const request = mixed();
      expect((await send(request)).unresolved).toMatchObject([{ kind: 'new' }]);
      steps().fail = () => false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { unresolved } = await send(request, again);
        expect(unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
      }
      expect(items()).toEqual(milkRow);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('after the provider: a failed search keeps the added lines and the paid result', async () => {
      reply([tarragon]);
      const { searchManyProducts } = doubles.catalog.search;
      vi.spyOn(doubles.catalog.search, 'searchManyProducts')
        .mockImplementationOnce(searchManyProducts)
        .mockImplementationOnce(searchManyProducts)
        .mockRejectedValueOnce(new Error('search failed'));
      const request = mixed();
      const first = await send(request);
      expect([first.status, first.body.results.added.length]).toEqual([200, 1]);
      expect(first.unresolved).toMatchObject([{ text: 'тархун', kind: 'unavailable' }]);
      expect((await send(request, again)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect(items()).toEqual(milkRow);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('parse in progress: a copy says unknown, and later gets the finished answer', async () => {
      const provider = holdProvider();
      const request = mixed();
      const first = send(request);
      await provider.called;
      const copy = await send(request, again);
      expect(copy.body.results.added).toHaveLength(1);
      expect(copy.unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
      provider.answer([tarragon]);
      const { body, unresolved } = await first;
      expect(unresolved).toMatchObject([{ kind: 'new' }]);
      expect((await send(request, again)).body).toEqual(body);
      expect(items()).toEqual(milkRow);
      expect(doubles.prompts).toHaveLength(1);
    });

    it.each([
      ['finished', 'new', () => reply([tarragon])],
      ['ended with an unknown outcome', 'unknown', loseParse],
    ])('a copy still searching when the first one %s writes nothing', async (...row) => {
      const [, kind, provider] = row;
      provider();
      const { searchManyProducts } = doubles.catalog.search;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const searching = new Promise<void>((reached) => {
        vi.spyOn(doubles.catalog.search, 'searchManyProducts').mockImplementationOnce(
          async (input) => {
            reached();
            await released;
            return searchManyProducts(input);
          }
        );
      });
      const request = mixed();
      const late = send(request, again);
      await searching;
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind }]);
      doubles.catalog.state.items = [];
      release();
      expect((await late).body).toEqual(first.body);
      expect(items()).toEqual([]);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it('cleanup: expired rows go, live ones stay, and its failure does not stop an import', async () => {
      const live = { requestId: newImportRequestId(), text: 'молоко' };
      const first = await send(live);
      const [row] = steps().rows.values();
      steps().rows.set('user-c:old', { ...row, userId: 'user-c', expiresAt: new Date(0) });
      steps().fail = (operation) => operation === 'cleanup';
      expect((await send({ text: 'яйца' }, again)).status).toBe(200);
      expect(steps().rows.has('user-c:old')).toBe(true);
      steps().fail = () => false;
      expect((await send({ text: 'яйца' }, again)).status).toBe(200);
      expect(steps().rows.has('user-c:old')).toBe(false);
      expect((await send(live, again)).body).toEqual(first.body);
    });
  });

  it.each([
    ['as old as the limit', -IMPORT_REQUEST_TTL_MS + 5_000, 200],
    ['older than the limit', -IMPORT_REQUEST_TTL_MS - 5_000, 409],
    ['from a clock ahead by more than the limit', IMPORT_REQUEST_TTL_MS + 5_000, 409],
  ])('a step %s', async (_name, shift, status) => {
    const result = await send({
      requestId: newImportRequestId(Date.now() + shift),
      text: 'молоко',
    });
    expect(result.status).toBe(status);
    if (status === 409) {
      expect(result.body.code).toBe('IMPORT_EXPIRED');
      expect(items()).toEqual([]);
    }
  });

  it('keeps a row for as long as its id can be accepted', async () => {
    const before = Date.now();
    await send({ text: 'молоко' });
    const [row] = steps().rows.values();
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 2 * IMPORT_REQUEST_TTL_MS);
  });
});

describe('a refused AI call', () => {
  it.each([
    ['the daily quota', 429],
    ['the monthly budget', 503],
  ])('%s: the provider is not called', async (_name, status) => {
    doubles.quota.mockImplementation(async () =>
      Response.json({ error: 'refused' }, { status: status as number })
    );
    expect((await send({ text: 'тархун' })).status).toBe(status);
    expect(doubles.prompts).toEqual([]);
    expect(ownProducts()).toEqual([]);
  });

  it('is the whole answer when there is nothing else, and may be repeated', async () => {
    doubles.quota.mockResolvedValueOnce(Response.json({ error: 'used up' }, { status: 429 }));
    const request = { requestId: newImportRequestId(), text: 'тархун' };
    const refused = await send(request);
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({ error: 'used up' });
    expect(refused.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);

    reply([tarragon]);
    expect((await send(request)).unresolved).toMatchObject([{ kind: 'new' }]);
  });

  it('keeps what was added and shows the reason on the remaining lines', async () => {
    doubles.quota.mockResolvedValueOnce(Response.json({ error: 'used up' }, { status: 429 }));
    const result = await send({ text: 'молоко\nтархун' });
    expect(result.status).toBe(200);
    expect(items()).toEqual([['milk', null]]);
    expect(result.unresolved).toMatchObject([
      { text: 'тархун', kind: 'unavailable', message: 'used up' },
    ]);
  });

  it.each([
    ['en', 'Too many attempts. Please try again later.'],
    ['ru', 'Слишком много попыток. Попробуйте позже.'],
  ])('answers 429 in the request language (%s)', async (locale, error) => {
    doubles.rateLimited = true;
    const result = await send({ text: 'тархун', locale });
    expect(result.status).toBe(429);
    expect(result.body).toEqual({ error });
    expect(doubles.prompts).toEqual([]);
  });
});

describe('malformed requests', () => {
  const raw = (body: string, locale = 'en') =>
    POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
        body,
      })
    );

  it.each([
    ['ru', 'Текст слишком длинный: не больше 2000 символов'],
    ['en', 'The text is too long: at most 2000 characters'],
  ])('names the text limit in the request language (%s)', async (locale, error) => {
    const result = await send({ text: 'м'.repeat(2001), locale });
    expect(result).toMatchObject({ status: 400, body: { error } });
    expect((await send({ text: 'м'.repeat(2000), locale })).status).not.toBe(400);
  });

  it('rejects invalid JSON, a bad list id and an oversized payload without quoting them', async () => {
    const marker = 'secret-import-body-snippet';
    const invalid = await raw(`{"text":"Молоко", "bad": "${marker}`, 'ru');
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'Некорректный запрос' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(marker);

    expect(await send({ text: 'Milk', listId: 'bad list id!' })).toMatchObject({
      status: 400,
      body: { error: 'Invalid request' },
    });

    const oversized = await raw(JSON.stringify({ text: 'Milk', extra: 'x'.repeat(70_000) }));
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: 'Request payload is too large' });
    expect(doubles.prompts).toEqual([]);
  });

  it.each([
    ['no request id', { requestId: undefined }],
    ['a request id without a time', { requestId: 'a'.repeat(32) }],
    ['choices that are not a list', { choices: {} }],
    ['a choice for a line that is not there', { choices: [{ line: 1 }] }],
    ['two choices for one line', { choices: [{ line: 0 }, { line: 0 }] }],
    ['a pick without a product', { choices: [{ line: 0, pick: null }] }],
    ['a note that is not text', { choices: [{ line: 0, note: 5 }] }],
  ])('rejects %s', async (_name, wrong) => {
    const body = { listId: 'list-b', text: 'молоко', requestId: newImportRequestId(), ...wrong };
    expect((await raw(JSON.stringify(body))).status).toBe(400);
    expect(items()).toEqual([]);
  });

  it('refuses a guest', async () => {
    doubles.user = { id: 'user-b', role: 'USER', isGuest: true };
    expect((await send({ text: 'молоко' })).status).toBe(403);
    expect(items()).toEqual([]);
  });
});

describe('the prompt and the funnel', () => {
  it('shows the visible catalogue and asks for no emoji', async () => {
    reply([tarragon]);
    await send({ text: 'тархун' });
    expect(doubles.prompts[0]).toContain('- milk | Молоко | Milk | Молочные продукты');
    expect(doubles.prompts[0]).toContain('- Dairy (Молочные продукты)');
    expect(doubles.prompts[0]).not.toMatch(/emoji|\p{Extended_Pictographic}/iu);
  });

  it('records an addition once and survives a failed recording', async () => {
    doubles.record.mockRejectedValueOnce(new Error('record failed'));
    expect((await send({ text: 'молоко\nяйца' })).status).toBe(200);
    expect(doubles.record).toHaveBeenCalledExactlyOnceWith({
      type: 'ITEM_ADD',
      userId: 'user-b',
      guestId: null,
    });
    await send({ text: 'хлеб' });
    expect(doubles.record).toHaveBeenCalledTimes(1);
  });
});
