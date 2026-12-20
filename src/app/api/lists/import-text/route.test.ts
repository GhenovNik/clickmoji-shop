// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCALIZED_API_ERROR_HEADER, LOCALIZED_API_ERROR_VALUE } from '@/lib/api-error-source';
import {
  IMPORT_REQUEST_TTL_MS,
  newImportRequestId,
  type ImportIssue,
  type ImportLineChoice,
} from '@/lib/import-request';
import { createFakeCatalog, fakeVariant } from '@/test/fake-catalog-db';
import { stubSharedRedis } from '@/test/fake-redis';

// The route, the FR-6 table, the AI response parsing and the request store run for real; the
// @google/genai SDK, the database, the search and Redis are faked. The same flow runs against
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
const { forgetImportRequests, importRequestStore, MAX_LIVE_IMPORTS_PER_USER } =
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
  ...(issue.note && { note: issue.note }),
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

let redis: ReturnType<typeof stubSharedRedis>;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
  redis = stubSharedRedis();
  forgetImportRequests();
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
    expect(redis.commands).toEqual([]);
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
      { text: 'тархун', kind: 'new', draft: { nameRu: 'Тархун' } },
      { text: 'лимонад 2 шт', note: '2 шт', kind: 'new', draft: { nameRu: 'Лимонад' } },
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

  it('stops at the creation limit and keeps the rest', async () => {
    doubles.catalog.state.users[0].createdProductsCount = 9;
    const choice = (line: number, name: string): ImportLineChoice => {
      const draft = { nameRu: name, nameEn: name, categoryId: 'cat-dairy' };
      return { line, draft, confirmation: { name, rejected: [], draft } };
    };
    const { unresolved } = await send({
      text: 'тархун\nситро\nмолоко',
      choices: [choice(0, 'тархун'), choice(1, 'ситро')],
    });
    expect(kinds(unresolved)).toEqual([['ситро', 'limit']]);
    expect(ownProducts()).toHaveLength(1);
    expect(items()).toHaveLength(2);
  });

  it('writes nothing when one insert fails', async () => {
    doubles.catalog.state.failItem = (id) => id === 'eggs';
    expect((await send({ text: 'молоко\nяйца' })).status).toBe(500);
    expect(items()).toEqual([]);
    expect(doubles.record).not.toHaveBeenCalled();
  });
});

describe('FR-10: the same request again', () => {
  const unknown = 'It is not known whether the recognition finished';
  const mixed = () => ({ requestId: newImportRequestId(), text: 'молоко 2 л\nтархун' });

  it('returns the former result without a second record or call', async () => {
    reply([tarragon]);
    const request = mixed();
    const first = await send(request);
    const second = await send(request);
    expect(second.body).toEqual(first.body);
    expect(items()).toEqual([['milk', '2 л']]);
    expect(doubles.prompts).toHaveLength(1);
    expect(doubles.quota).toHaveBeenCalledTimes(1);
  });

  it('a concurrent copy does not start a second call or add twice', async () => {
    let answer!: (text: string) => void;
    const reached = new Promise<void>((started) => {
      doubles.reply = () => {
        started();
        return new Promise((resolve) => (answer = resolve));
      };
    });
    const request = mixed();
    const first = send(request);
    await reached;
    const second = await send(request);
    expect(second.unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
    answer(JSON.stringify([tarragon]));
    expect((await first).unresolved).toMatchObject([{ kind: 'new' }]);
    expect(doubles.prompts).toHaveLength(1);
    expect(items()).toEqual([['milk', '2 л']]);
  });

  /** The route with an empty memory of its own; the database and Redis stay shared. */
  const otherInstance = async () => {
    vi.resetModules();
    return (await import('./route')).POST;
  };
  const lostParse = () => {
    doubles.reply = () => {
      throw new Error('socket closed');
    };
  };
  const isOpening = ([name, key]: string[]) => name === 'SET' && key.includes(':request:');
  const isReading = ([name, key]: string[]) => name === 'GET' && key.includes(':request:');
  /** Holds the first matching command on its way to Redis. */
  const holdRedis = (matches: (command: string[]) => boolean) => {
    const reach = globalThis.fetch;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const held = new Promise<void>((reached) => {
      let waiting = false;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (!waiting && matches(JSON.parse(String(init.body)).map(String))) {
          waiting = true;
          reached();
          await released;
        }
        return reach(url, init);
      });
    });
    return { held, release };
  };
  /** Lets everything run that does not wait for the held command. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  describe('copies that arrive while Redis is still being asked about the request', () => {
    const changed = 'яйца';
    /** Answered by another instance, then the person removed the row; two copies arrive here. */
    const twoCopies = async (
      matches: (command: string[]) => boolean,
      texts: [string | null, string | null]
    ) => {
      reply([tarragon]);
      const request = mixed();
      const former = await send(request);
      doubles.catalog.state.items = [];
      forgetImportRequests();
      const transaction = vi.spyOn(doubles.catalog.prisma, '$transaction');
      const searched = doubles.catalog.state.searched.length;
      const { held, release } = holdRedis(matches);
      const copy = (text: string | null) => send({ ...request, ...(text && { text }) });
      const first = copy(texts[0]);
      await held;
      const second = copy(texts[1]);
      await settle();
      release();
      const answers = await Promise.all([first, second]);
      expect(transaction).not.toHaveBeenCalled();
      expect(items()).toEqual([]);
      expect(doubles.catalog.state.searched).toHaveLength(searched);
      expect(doubles.prompts).toHaveLength(1);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
      return { former, answers };
    };
    const reused = [409, 'IMPORT_REUSED'];

    describe.each([
      ['SET NX', isOpening],
      ['the read', isReading],
    ])('%s is slow', (_name, matches) => {
      it('a finished request: both get its answer and the removed row stays removed', async () => {
        const { former, answers } = await twoCopies(matches, [null, null]);
        for (const { status, body } of answers) expect([status, body]).toEqual([200, former.body]);
      });

      it('another text in both: both are refused before any work', async () => {
        const { answers } = await twoCopies(matches, [changed, changed]);
        for (const { status, body } of answers) expect([status, body.code]).toEqual(reused);
      });

      it('another text only in the first: the second still gets the former answer', async () => {
        const { former, answers } = await twoCopies(matches, [changed, null]);
        expect([answers[0].status, answers[0].body.code]).toEqual(reused);
        expect([answers[1].status, answers[1].body]).toEqual([200, former.body]);
      });

      it('another text only in the second: it is refused', async () => {
        const { former, answers } = await twoCopies(matches, [null, changed]);
        expect([answers[0].status, answers[0].body]).toEqual([200, former.body]);
        expect([answers[1].status, answers[1].body.code]).toEqual(reused);
      });
    });

    it('a new request and a hanging Redis: one write, one call, one timeout for both', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise<Response>((_, reject) => {
              init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })
        )
      );
      reply([tarragon]);
      const transaction = vi.spyOn(doubles.catalog.prisma, '$transaction');
      const request = mixed();
      const started = Date.now();
      const first = send(request);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const answers = await Promise.all([first, send(request)]);
      expect(Date.now() - started).toBeLessThan(1_450);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      const outcomes = answers.map(({ unresolved }) => unresolved[0].kind);
      expect(outcomes.sort()).toEqual(['new', 'unknown']);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(items()).toEqual([['milk', '2 л']]);
      expect(doubles.prompts).toHaveLength(1);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it('a failed admission fails its copies and leaves nothing behind', async () => {
      const request = { requestId: newImportRequestId(), text: 'молоко' };
      const former = await send(request);
      let broken = true;
      vi.doMock('node:zlib', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:zlib')>();
        const brotliCompressSync: typeof actual.brotliCompressSync = (...input) => {
          if (broken) throw new Error('out of memory');
          return actual.brotliCompressSync(...input);
        };
        return { ...actual, brotliCompressSync };
      });
      try {
        const post = await otherInstance();
        const failed = await Promise.all([send(request, post), send(request, post)]);
        expect(failed.map(({ status }) => status)).toEqual([500, 500]);
        broken = false;
        expect((await send(request, post)).body).toEqual(former.body);
      } finally {
        vi.doUnmock('node:zlib');
      }
    });
  });

  describe('another instance, with Redis', () => {
    const removeRows = () => (doubles.catalog.state.items = []);

    it.each([
      ['the outcome of the parse is unknown', 'unknown', lostParse],
      [
        'the AI step was refused',
        'unavailable',
        () => {
          doubles.rateLimited = true;
        },
      ],
      [
        'the final answer was not stored',
        'new',
        () => {
          reply([tarragon]);
          redis.fail = ([name, key, value]) =>
            name === 'SET' && key.includes(':request:') && value.includes('"response"');
        },
      ],
    ])('%s: a repeat does not bring back a removed row', async (_name, kind, provider) => {
      provider();
      const request = mixed();
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind }]);
      const calls = doubles.quota.mock.calls.length;
      removeRows();
      const post = await otherInstance();
      const transaction = vi.spyOn(doubles.catalog.prisma, '$transaction');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const repeat = await send(request, post);
        expect([repeat.status, repeat.body]).toEqual([200, first.body]);
      }
      expect(transaction).not.toHaveBeenCalled();
      expect(items()).toEqual([]);
      expect(doubles.quota).toHaveBeenCalledTimes(calls);
      expect((await send({ ...request, text: 'яйца' }, post)).body.code).toBe('IMPORT_REUSED');
    });

    it.each([
      ['finished', 'new', () => reply([tarragon])],
      ['ended with an unknown outcome', 'unknown', lostParse],
    ])('a copy searched there while the first one %s: it writes nothing', async (...row) => {
      const [, kind, provider] = row;
      provider();
      const request = mixed();
      const post = await otherInstance();
      const search = doubles.catalog.search.searchManyProducts;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const searching = new Promise<void>((reached) => {
        vi.spyOn(doubles.catalog.search, 'searchManyProducts').mockImplementationOnce(
          async (input) => {
            reached();
            await released;
            return search(input);
          }
        );
      });
      const late = send(request, post);
      await searching;
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind }]);
      removeRows();
      const transaction = vi.spyOn(doubles.catalog.prisma, '$transaction');
      release();
      expect((await late).body).toEqual(first.body);
      expect(transaction).not.toHaveBeenCalled();
      expect(items()).toEqual([]);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it('a Redis that fails to store what was written does not stop the import', async () => {
      reply([tarragon]);
      redis.fail = ([, , value]) => Boolean(value?.includes('"written"'));
      const result = await send(mixed());
      expect(result.unresolved).toMatchObject([{ kind: 'new' }]);
      expect(items()).toEqual([['milk', '2 л']]);
      expect(doubles.prompts).toHaveLength(1);
    });

    it('a request admitted without Redis does not get the parse of another text', async () => {
      const kefir = { line: 1, nameRu: 'Кефир', nameEn: 'Kefir', categoryName: 'Dairy' };
      const request = { requestId: newImportRequestId(), text: 'тархун' };
      reply([tarragon]);
      await send(request);
      const post = await otherInstance();
      const other = { ...request, text: 'молоко\nкефир' };
      redis.fail = () => true;
      doubles.rateLimited = true;
      expect((await send(other, post)).unresolved).toMatchObject([{ kind: 'unavailable' }]);
      redis.fail = () => false;
      doubles.rateLimited = false;
      reply([kefir]);
      expect((await send(other, post)).unresolved).toMatchObject([
        { text: 'кефир', kind: 'new', draft: { nameEn: 'Kefir' } },
      ]);
      expect(doubles.prompts).toHaveLength(2);
    });

    it('a request admitted without Redis leaves the record of another text alone', async () => {
      const request = { requestId: newImportRequestId(), text: 'молоко' };
      await send(request);
      const stored = [...redis.values];
      const post = await otherInstance();
      redis.fail = () => true;
      doubles.catalog.state.failItem = () => true;
      expect((await send({ ...request, text: 'яйца' }, post)).status).toBe(500);
      redis.fail = () => false;
      doubles.catalog.state.failItem = () => false;
      expect((await send({ ...request, text: 'яйца' }, post)).status).toBe(200);
      expect([...redis.values].filter(([key]) => key.includes(request.requestId))).toEqual(
        stored.filter(([key]) => key.includes(request.requestId))
      );
    });
  });

  describe('a copy that was still searching when the other one finished', () => {
    /** Starts one copy, holds it in its search, and lets `meanwhile` run in between. */
    const overtaken = async (request: Body, meanwhile: () => Promise<void>) => {
      const search = doubles.catalog.search.searchManyProducts;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const searching = new Promise<void>((reached) => {
        vi.spyOn(doubles.catalog.search, 'searchManyProducts').mockImplementationOnce(
          async (input) => {
            reached();
            await released;
            return search(input);
          }
        );
      });
      const late = send(request);
      await searching;
      await meanwhile();
      release();
      return late;
    };

    it.each([
      ['without Redis', ''],
      ['with Redis', 'https://redis.invalid'],
    ])('%s: gets the result of the parse, not "unknown"', async (_name, url) => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', url);
      reply([tarragon]);
      const request = mixed();
      let first!: Awaited<ReturnType<typeof send>>;
      const late = await overtaken(request, async () => {
        first = await send(request);
        expect(first.unresolved).toMatchObject([{ kind: 'new' }]);
      });
      expect(late.unresolved).toMatchObject([{ text: 'тархун', kind: 'new' }]);
      expect(late.body).toEqual(first.body);
      expect(doubles.prompts).toHaveLength(1);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
      expect(items()).toEqual([['milk', '2 л']]);
      expect((await send(request)).body).toEqual(first.body);
    });

    it.each([
      ['a finished request', () => reply([tarragon]), 'new'],
      [
        'a request with an unknown outcome',
        () => {
          doubles.reply = () => {
            throw new Error('socket closed');
          };
        },
        'unknown',
      ],
    ])('%s: does not bring back a removed row', async (_name, provider, kind) => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
      provider();
      const request = mixed();
      const late = await overtaken(request, async () => {
        await send(request);
        doubles.catalog.state.items = [];
      });
      expect(late.unresolved).toMatchObject([{ kind }]);
      expect(items()).toEqual([]);
      expect((await send(request)).body).toEqual(late.body);
      expect(items()).toEqual([]);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });
  });

  it('copies that reach the write together write once, and a failed write can be repeated', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    const transaction = vi.spyOn(doubles.catalog.prisma, '$transaction');
    const request = { requestId: newImportRequestId(), text: 'молоко' };
    doubles.catalog.state.failItem = () => true;
    const failed = await Promise.all([send(request), send(request)]);
    expect(failed.map(({ status }) => status)).toEqual([500, 500]);
    expect(transaction).toHaveBeenCalledTimes(1);

    doubles.catalog.state.failItem = () => false;
    const [first, second] = await Promise.all([send(request), send(request)]);
    expect([first.status, second.body]).toEqual([200, first.body]);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(items()).toEqual([['milk', null]]);
  });

  it('a break after the provider accepted: the outcome is unknown until a new request', async () => {
    doubles.reply = () => {
      throw new Error('socket closed');
    };
    const request = mixed();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await send(request);
      expect(result.status).toBe(200);
      expect(result.unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
      expect(result.body.results.added).toHaveLength(1);
    }
    expect(doubles.quota).toHaveBeenCalledTimes(1);
    expect(items()).toEqual([['milk', '2 л']]);

    // "Parse again" is a new request for the remaining line.
    reply([tarragon]);
    expect((await send({ text: 'тархун' })).unresolved).toMatchObject([{ kind: 'new' }]);
    expect(doubles.quota).toHaveBeenCalledTimes(2);
  });

  it('a break after the write: the repeat finds its records and the saved parse', async () => {
    reply([tarragon]);
    redis.fail = ([name, key, value]) =>
      name === 'SET' && key.includes(':request:') && value.includes('response');
    const request = mixed();
    const first = await send(request);
    const second = await send(request);
    expect(second.body).toEqual(first.body);
    expect(items()).toEqual([['milk', '2 л']]);
    expect(doubles.prompts).toHaveLength(1);
  });

  it('a parse that Redis did not store is still known to this instance', async () => {
    reply([tarragon]);
    redis.fail = ([name, key, value]) =>
      name === 'SET' &&
      (value.includes('response') || (key.includes(':parse:') && value !== 'started'));
    const request = mixed();
    const first = await send(request);
    expect((await send(request)).body).toEqual(first.body);
    // Another instance sees only that a call was started, and does not pay for a second one.
    forgetImportRequests();
    expect((await send(request)).unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
    expect(doubles.prompts).toHaveLength(1);
  });

  it('another instance gets the stored result through Redis', async () => {
    reply([tarragon]);
    const request = mixed();
    const first = await send(request);
    forgetImportRequests();
    expect((await send(request)).body).toEqual(first.body);
    forgetImportRequests();
    const reused = await send({ ...request, text: 'яйца' });
    expect(reused.body.code).toBe('IMPORT_REUSED');
    expect(items()).toEqual([['milk', '2 л']]);
    expect(doubles.prompts).toHaveLength(1);
  });

  it('another instance does not start a second call, and later sees the result of the first', async () => {
    let answer!: (text: string) => void;
    const reached = new Promise<void>((started) => {
      doubles.reply = () => {
        started();
        return new Promise((resolve) => (answer = resolve));
      };
    });
    const request = mixed();
    const first = send(request);
    await reached;
    forgetImportRequests();
    expect((await send(request)).unresolved).toMatchObject([{ kind: 'unknown' }]);
    answer(JSON.stringify([tarragon]));
    const { body } = await first;
    forgetImportRequests();
    expect((await send(request)).body).toEqual(body);
    expect(doubles.prompts).toHaveLength(1);
  });

  it('rejects the same id with another text or another choice', async () => {
    const request = { requestId: newImportRequestId(), text: 'молоко' };
    await send(request);
    const single: ImportLineChoice[] = [{ line: 0, single: true }];
    for (const other of [{ text: 'яйца' }, { choices: single }]) {
      const result = await send({ ...request, ...other });
      expect(result.status).toBe(409);
      expect(result.body.code).toBe('IMPORT_REUSED');
    }
    expect(items()).toEqual([['milk', null]]);
  });

  it.each([
    ['as old as the limit', -IMPORT_REQUEST_TTL_MS + 5_000, 200],
    ['older than the limit', -IMPORT_REQUEST_TTL_MS - 5_000, 409],
    ['from a clock ahead by more than the limit', IMPORT_REQUEST_TTL_MS + 5_000, 409],
  ])('a request %s', async (_name, shift, status) => {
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

  it('keeps a record for as long as its id can be accepted', async () => {
    await send({ text: 'молоко' });
    const [, , , , seconds] = redis.commands[0];
    expect(Number(seconds) * 1000).toBeGreaterThanOrEqual(2 * IMPORT_REQUEST_TTL_MS);
  });

  describe('Redis changes between the attempts, after the provider was called', () => {
    const noRedis = () => vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    const down = () => (redis.fail = () => true);
    const lostParse = () => {
      doubles.reply = () => {
        throw new Error('socket closed');
      };
    };
    type Attempt = Awaited<ReturnType<typeof send>>;
    const expectOneCall = (repeats: Attempt[], kind: string) => {
      for (const { status, unresolved } of repeats) {
        expect(status).toBe(200);
        expect(unresolved).toMatchObject([{ text: 'тархун', kind }]);
      }
      expect(doubles.prompts.length).toBeLessThanOrEqual(1);
      expect(doubles.quota.mock.calls.length).toBeLessThanOrEqual(1);
      expect(items()).toEqual([['milk', '2 л']]);
    };

    it.each([
      ['a saved result', 'new', () => reply([tarragon])],
      ['a lost result', 'unknown', lostParse],
    ])('present, then gone: %s', async (_name, kind, provider) => {
      provider();
      const request = mixed();
      const first = await send(request);
      down();
      expectOneCall([first, await send(request), await send(request)], kind);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a saved result', 'new', () => reply([tarragon])],
      ['a lost result', 'unknown', lostParse],
    ])('absent, then present: %s', async (_name, kind, provider) => {
      provider();
      noRedis();
      const request = mixed();
      const first = await send(request);
      vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
      expectOneCall([first, await send(request), await send(request)], kind);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a saved result', 'new', () => reply([tarragon])],
      ['a lost result', 'unknown', lostParse],
    ])('the reply to the claim is lost: %s', async (_name, kind, provider) => {
      provider();
      redis.loseAnswer = ([name, key]) => name === 'SET' && key.includes(':parse:');
      const request = mixed();
      const first = await send(request);
      redis.loseAnswer = () => false;
      expectOneCall([first, await send(request), await send(request)], kind);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    /** Another instance has called the provider and has no result yet. */
    const startedElsewhere = async () => {
      lostParse();
      const request = mixed();
      await send(request);
      forgetImportRequests();
      reply([tarragon]);
      return request;
    };

    it('a foreign call seen once stays unknown when Redis is gone', async () => {
      const request = await startedElsewhere();
      const seen = await send(request);
      down();
      const gone = [await send(request), await send(request)];
      expectOneCall([seen, ...gone], 'unknown');
      expect(doubles.quota).toHaveBeenCalledTimes(1);

      // When Redis is back, the finished result is still learned from it.
      redis.fail = () => false;
      for (const key of redis.values.keys()) {
        if (key.includes(':parse:')) {
          redis.values.set(key, JSON.stringify({ products: [], shownIds: [] }));
        }
      }
      expect((await send(request)).unresolved).toMatchObject([{ kind: 'unrecognized' }]);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['fails', () => (redis.fail = ([name, key]) => name === 'GET' && key.includes(':parse:'))],
      [
        'finds garbage',
        () => {
          for (const key of redis.values.keys())
            if (key.includes(':parse:')) redis.values.set(key, '{"products":7}');
        },
      ],
      [
        'finds nothing any more',
        () => {
          redis.loseAnswer = ([name, key]) => {
            if (name === 'SET' && key.includes(':parse:')) redis.values.delete(key);
            return false;
          };
        },
      ],
    ])('a claim that exists, but reading it %s: unknown', async (_name, spoil) => {
      const request = await startedElsewhere();
      spoil();
      expectOneCall([await send(request), await send(request)], 'unknown');
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'Redis is gone before the claim',
        () =>
          ([, key]: string[]) =>
            key.includes(':parse:'),
      ],
      [
        'its record cannot be read',
        () =>
          ([name]: string[]) =>
            name === 'GET',
      ],
    ])('a request known to be elsewhere is not claimed when %s', async (_name, failing) => {
      const request = await startedElsewhere();
      redis.fail = failing();
      const attempts = [await send(request)];
      down();
      attempts.push(await send(request));
      expectOneCall(attempts, 'unknown');
      expect(doubles.quota).toHaveBeenCalledTimes(1);
    });
  });

  describe('many later requests', () => {
    const on = () => vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
    const off = () => vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    /** Enough to push anything out of a memory of 500 records. */
    const press = async (userId = 'user-b', count = 600) => {
      for (let n = 0; n < count; n += 1) {
        await importRequestStore(userId, newImportRequestId()).open('text');
      }
    };
    const modes: Array<[string, () => void, () => void]> = [
      ['without Redis', off, off],
      ['Redis present, then gone', on, off],
      ['Redis absent, then present', off, on],
    ];

    it.each(modes)(
      '%s: an exact request keeps its text and its answer',
      async (_n, start, then) => {
        start();
        const request = { requestId: newImportRequestId(), text: 'молоко 2 л' };
        const first = await send(request);
        await press();
        then();
        const single: ImportLineChoice[] = [{ line: 0, single: true }];
        for (const other of [{ text: 'яйца' }, { choices: single }]) {
          const reused = await send({ ...request, ...other });
          expect([reused.status, reused.body.code]).toEqual([409, 'IMPORT_REUSED']);
        }
        expect(items()).toEqual([['milk', '2 л']]);

        // The person has removed the row: the repeat must not bring it back.
        doubles.catalog.state.items = [];
        const repeat = await send(request);
        expect([repeat.status, repeat.body]).toEqual([200, first.body]);
        expect(items()).toEqual([]);
        expectNoAiCall();
      }
    );

    it.each(modes)('%s: a saved parse is still returned', async (_n, start, then) => {
      start();
      reply([tarragon]);
      const request = mixed();
      const first = await send(request);
      await press();
      then();
      doubles.catalog.state.items = [];
      const repeat = await send(request);
      expect([repeat.status, repeat.body]).toEqual([200, first.body]);
      expect((await send({ ...request, text: 'яйца' })).body.code).toBe('IMPORT_REUSED');
      expect(doubles.prompts).toHaveLength(1);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
      expect(items()).toEqual([]);
    });

    it.each(modes)('%s: a lost parse stays unknown and writes nothing', async (_n, start, then) => {
      start();
      doubles.reply = () => {
        throw new Error('socket closed');
      };
      const request = mixed();
      const first = await send(request);
      await press();
      then();
      doubles.catalog.state.items = [];
      const repeat = await send(request);
      expect(repeat.unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
      expect(repeat.body).toEqual(first.body);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
      expect(items()).toEqual([]);
    });

    it('over the limit a new request is refused, a known one and another user are not', async () => {
      off();
      const known = { requestId: newImportRequestId(), text: 'молоко' };
      const first = await send(known);
      await press('user-b', MAX_LIVE_IMPORTS_PER_USER - 1);

      const searched = doubles.catalog.state.searched.length;
      const fresh = { requestId: newImportRequestId(), text: 'яйца\nтархун' };
      const refused = await send(fresh);
      expect([refused.status, refused.body]).toEqual([
        429,
        { error: 'Too many attempts. Please try again later.' },
      ]);
      expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(refused.headers.get(LOCALIZED_API_ERROR_HEADER)).toBe(LOCALIZED_API_ERROR_VALUE);
      expect(doubles.catalog.state.searched).toHaveLength(searched);
      expect(items()).toEqual([['milk', null]]);
      expectNoAiCall();

      expect((await send(known)).body).toEqual(first.body);
      expect((await send({ ...known, text: 'яйца' })).body.code).toBe('IMPORT_REUSED');

      doubles.user = { id: 'user-c', role: 'USER' };
      doubles.catalog.state.lists.push({ id: 'list-c', name: 'Покупки', userId: 'user-c' });
      expect((await send({ text: 'яйца', listId: 'list-c' })).status).toBe(200);

      // The records expire and free the place; the refused request is then an expired one.
      doubles.user = { id: 'user-b', role: 'USER' };
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * IMPORT_REQUEST_TTL_MS + 1_000 });
      try {
        expect((await send({ text: 'яйца' })).status).toBe(200);
        expect((await send(known)).body.code).toBe('IMPORT_EXPIRED');
      } finally {
        vi.useRealTimers();
      }
    });

    it('the size of the stored answers has a limit too, and expired ones free it', async () => {
      off();
      const { randomBytes } = await import('node:crypto');
      // Random text cannot be packed.
      const answer = randomBytes(1024 * 1024).toString('base64');
      let stored = 0;
      for (; ; stored += 1) {
        const store = importRequestStore('user-b', `large-${stored}`);
        if ((await store.open('text')).state === 'limited') break;
        await store.writeOnce(async () => answer);
        await store.saveResponse('text', answer);
      }
      expect(stored).toBe(16);
      expect((await send({ text: 'молоко' })).status).toBe(429);
      expect(items()).toEqual([]);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * IMPORT_REQUEST_TTL_MS + 1_000 });
      try {
        expect((await send({ text: 'молоко' })).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  const hang = (_url: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  const notFound = async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
  };
  describe.each([
    ['not configured', () => vi.stubEnv('UPSTASH_REDIS_REST_URL', '')],
    ['not resolved (ENOTFOUND)', () => vi.stubGlobal('fetch', vi.fn(notFound))],
    ['not answering in time', () => vi.stubGlobal('fetch', vi.fn(hang))],
    ['answering with a page', () => vi.stubGlobal('fetch', async () => new Response('<html>'))],
    [
      'answering with garbage',
      () => vi.stubGlobal('fetch', async () => Response.json({ result: 7 })),
    ],
  ])('production with Redis %s', (_name, breakRedis) => {
    beforeEach(() => {
      vi.stubEnv('NODE_ENV', 'production');
      breakRedis();
      reply([tarragon]);
    });

    it('adds exact cards, parses the rest once and does not wait long', async () => {
      const started = Date.now();
      const result = await send({ text: 'молоко\nтархун\nхлеб\nяйца, тархун' });
      expect(Date.now() - started).toBeLessThan(2_500);
      expect(result.status).toBe(200);
      expect(items()).toEqual([['milk', null]]);
      expect(kinds(result.unresolved)).toEqual([
        ['тархун', 'new'],
        ['хлеб', 'similar'],
        ['яйца, тархун', 'split'],
      ]);
      expect(doubles.prompts).toHaveLength(1);
      expect(doubles.quota).toHaveBeenCalledTimes(1);
      expect(ownProducts()).toEqual([]);
    });

    it('keeps the guarantees of FR-10 on this instance', async () => {
      const request = mixed();
      const first = await send(request);
      expect((await send(request)).body).toEqual(first.body);
      expect((await send({ ...request, text: 'яйца' })).body.code).toBe('IMPORT_REUSED');
      expect(doubles.prompts).toHaveLength(1);
      expect(items()).toEqual([['milk', '2 л']]);

      const lost = mixed();
      doubles.reply = () => {
        throw new Error('socket closed');
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { unresolved } = await send(lost);
        expect(unresolved).toMatchObject([{ kind: 'unknown', message: unknown }]);
      }
      expect(doubles.quota).toHaveBeenCalledTimes(2);
    });

    it('a concurrent copy on this instance does not start a second call', async () => {
      const request = mixed();
      const results = await Promise.all([send(request), send(request)]);
      const outcomes = results.map(({ unresolved }) => unresolved[0].kind).sort();
      expect(outcomes).toEqual(['new', 'unknown']);
      expect(doubles.prompts).toHaveLength(1);
      expect(items()).toEqual([['milk', '2 л']]);
    });

    it('a repeat on an instance that knows nothing writes no duplicates', async () => {
      const request = mixed();
      const { unresolved } = await send(request);
      forgetImportRequests();
      await send(request);
      expect(items()).toEqual([['milk', '2 л']]);

      const create = { ...request, requestId: newImportRequestId(), text: 'тархун' };
      const choices = [confirm(unresolved[0])];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { body } = await send({ ...create, choices });
        expect(body.results.created).toHaveLength(1);
        forgetImportRequests();
      }
      expect(ownProducts()).toHaveLength(1);
      expect(items()).toHaveLength(2);
    });
  });
});

describe('a refused AI call', () => {
  it.each([
    ['the daily quota', 429],
    ['the monthly budget', 503],
  ])('%s: the provider is not called, with or without Redis', async (_name, status) => {
    doubles.quota.mockImplementation(async () =>
      Response.json({ error: 'refused' }, { status: status as number })
    );
    for (const url of ['https://redis.invalid', '']) {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', url);
      expect((await send({ text: 'тархун' })).status).toBe(status);
    }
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
