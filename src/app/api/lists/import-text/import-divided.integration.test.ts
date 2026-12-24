// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { newImportRequestId, type ImportIssue } from '@/lib/import-request';
import { DIVIDED, PANTRY } from '@/test/import-note-examples';

// AGE-2096, stage 3 (FR-1, FR-3): one line becomes several products, and no quantity is lost or given
// to the wrong one. The real route writes to a real PostgreSQL and the stored rows are read back. Only
// the AI provider and the session are faked. Every expected note is written by hand. Opt-in: set
// INTEGRATION_DATABASE_URL to a disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;

const provider = vi.hoisted(() => ({
  calls: 0,
  reply: [] as unknown[],
  userId: '',
  /** What another request does while the AI is thinking. */
  meanwhile: async (): Promise<unknown> => undefined,
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async () => {
        provider.calls += 1;
        await provider.meanwhile();
        return { text: JSON.stringify(provider.reply) };
      },
    };
  },
}));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: provider.userId, role: 'USER' } } }),
}));
vi.mock('@/lib/prisma', async () => {
  const { createHookedPrisma } = await import('@/test/hooked-prisma');
  return createHookedPrisma(process.env.INTEGRATION_DATABASE_URL);
});

type Names = { ru: string; en: string; es: string };
type Choice = Record<string, unknown>;

describe.skipIf(!url)('a line that becomes several products, on PostgreSQL', () => {
  const tag = Array.from({ length: 6 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26))
  ).join('');
  let db: PrismaClient;
  let POST: (typeof import('./route'))['POST'];
  let categoryId: string;
  let listId: string;

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    ({ prisma: db } = await import('@/lib/prisma'));
    ({ POST } = await import('./route'));
    const order = 5_000_000 + Math.floor(Math.random() * 1_000_000);
    const category = { name: `Полка ${tag}`, nameEn: `Shelf ${tag}`, emoji: '🧺', order };
    categoryId = (await db.category.create({ data: category })).id;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await db.product.deleteMany({ where: { categoryId } });
    await db.user.deleteMany({ where: { email: { endsWith: `-${tag}@example.test` } } });
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });
  let users = 0;
  const newUser = async () => {
    const email = `divided-${(users += 1)}-${tag}@example.test`;
    provider.userId = (await db.user.create({ data: { email } })).id;
    listId = (await db.list.create({ data: { userId: provider.userId, name: 'Покупки' } })).id;
    provider.calls = 0;
    provider.reply = [];
    provider.meanwhile = async () => undefined;
  };
  beforeEach(newUser);

  const addProduct = async ({ ru, en, es }: Names) => {
    const own = { emoji: '', categoryId, isGlobal: false, createdById: provider.userId };
    return db.product.create({ data: { name: ru, nameEn: en, nameEs: es, ...own } });
  };
  async function send(
    text: string,
    choices?: Choice[],
    { language = 'en', requestId = newImportRequestId() } = {}
  ) {
    const response = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${language}` },
        body: JSON.stringify({ listId, requestId, text, ...(choices && { choices }) }),
      })
    );
    const { results, code } = await response.json();
    const issues: Array<ImportIssue & { divided?: true }> = results?.unresolved ?? [];
    return { status: response.status, code, issues };
  }
  /** Rows of one step may share a millisecond, so they are compared without their order. */
  const items = async () =>
    (await db.item.findMany({ where: { listId }, include: { product: true } }))
      .map(({ product, note }) => [product.name, note])
      .sort();

  const created = async () =>
    (await db.product.findMany({ where: { createdById: provider.userId } }))
      .map(({ name }) => name)
      .sort();

  it.each(DIVIDED)(
    'AC-1: the import divides "$text"',
    async ({ language, text, items: expected }) => {
      for (const names of PANTRY) await addProduct(names);
      expect((await send(text, undefined, { language })).issues).toEqual([]);
      expect(await items()).toEqual([...expected].sort());
      expect(provider.calls).toBe(0);
    }
  );

  it('the code of a product with a multiplication sign is not a note of its neighbour', async () => {
    for (const names of PANTRY) await addProduct(names);
    await addProduct({ ru: 'X-100', en: 'X-100', es: 'X-100' });
    expect((await send('X-100; Milk')).issues).toEqual([]);
    expect(await items()).toEqual([
      ['X-100', null],
      ['Молоко', null],
    ]);
  });

  describe('AC-2: the AI divides', () => {
    const named = (en: string, ru: string): Names => ({ ru, en, es: en });
    const lines = [
      {
        text: 'Kumquats 2 lb; Pomelos 3 lb',
        // The first name has the words of the whole line, as if it were one product.
        products: [named('Kumquats Pomelos', 'Кумкваты'), named('Pomelos', 'Помело')],
      },
      {
        text: 'Uncatalogued mix 2 l',
        products: [named('Uncatalogued mix', 'Смесь'), named('Raisins', 'Изюм')],
      },
    ];
    const ways = lines.flatMap(({ text, products: [first, second] }) =>
      [
        [first, second],
        [second, first],
      ].flatMap((answer) =>
        [[first], [second], [first, second], [second, first]].flatMap((confirmed) =>
          ['a card', 'a new product'].map((as) => ({ text, answer, confirmed, as, first }))
        )
      )
    );
    const entry = ({ ru, en }: Names, note?: string) => ({
      line: 1,
      nameRu: ru,
      nameEn: en,
      categoryName: `Shelf ${tag}`,
      ...(note && { note }),
    });
    /** What the window sends back with every press. */
    const echo = ({ single, divided, addition }: ImportIssue & { divided?: true }) => ({
      line: 0,
      ...(single && { single }),
      ...(divided && { divided }),
      ...(addition && { note: addition }),
    });

    it.each(ways)(
      '"$text" into $answer.0.en and $answer.1.en, $confirmed confirmed as $as',
      async ({ text, answer, confirmed, as, first }) => {
        provider.reply = answer.map((names) => entry(names, names === first ? 'fresh' : ''));
        const { issues } = await send(text);
        expect(issues.map(({ draft }) => draft?.nameRu)).toEqual(answer.map(({ ru }) => ru));
        // The person sees the note before the confirmation.
        expect(issues.map(({ note }) => note)).toEqual(
          answer.map((names) => (names === first ? `${text}, fresh` : text))
        );
        for (const names of confirmed) {
          let open = issues.filter(({ draft }) => draft?.nameRu === names.ru);
          const pick = as === 'a card' && { productId: (await addProduct(names)).id };
          for (let step = 0; step < 3 && open.length > 0; step += 1) {
            const [issue] = open;
            const { draft } = issue;
            const rejected = issue.cards.map(({ id }) => id);
            const confirmation = { name: issue.name, rejected, draft };
            const press = pick ? { pick } : { draft, confirmation };
            open = (await send(issue.text, [{ ...echo(issue), ...press }])).issues;
          }
        }
        // Each is in the list once, also when the first has the words of the whole line by now.
        expect(await items()).toEqual(
          confirmed.map((names) => [names.ru, names === first ? `${text}, fresh` : text]).sort()
        );
        expect(await created()).toEqual(confirmed.map(({ ru }) => ru).sort());
        expect(provider.calls).toBe(1);
      }
    );

    it('a card the AI points at in a line of one word keeps the line too', async () => {
      const card = await addProduct(named('Raisins', 'Изюм'));
      const text = 'Uncatalogued mix 2 l';
      provider.reply = [
        { ...entry(lines[1].products[0]), existingProductId: null },
        { ...entry(named('Dried grapes', 'Изюм')), existingProductId: card.id },
      ];
      const { issues } = await send(text);
      const [issue] = issues.filter(({ cards }) => cards.some(({ id }) => id === card.id));
      await send(issue.text, [{ ...echo(issue), pick: { productId: card.id } }]);
      expect(await items()).toEqual([['Изюм', text]]);
    });
  });

  // Stage 4, FR-2. The words of the whole line are "Uncatalogued mix", and a card may have them.
  describe('a card with the words of the whole line the AI divided', () => {
    const text = 'Uncatalogued mix 2 l';
    const mix = { ru: 'Смесь', en: 'Uncatalogued mix', es: 'Mezcla' };
    const raisins = { ru: 'Изюм', en: 'Raisins', es: 'Pasas' };
    const divided = { single: true, divided: true };
    const confirm = ({ ru, en }: Names, line = 0) => {
      const draft = { nameRu: ru, nameEn: en, categoryId };
      const confirmation = { name: 'Uncatalogued mix', rejected: [], draft };
      return { line, ...divided, draft, confirmation };
    };
    const entry = ({ ru, en }: Names, categoryName = `Shelf ${tag}`) => ({
      ...{ line: 1, nameRu: ru, nameEn: en, categoryName },
    });

    it('is not added for a confirmed product (the search before the write)', async () => {
      await addProduct(mix);
      expect((await send(text, [confirm(raisins)])).issues).toEqual([]);
      expect(await items()).toEqual([['Изюм', text]]);
      expect(await created()).toEqual(['Изюм', 'Смесь']);
      expect(provider.calls).toBe(0);
    });

    it('is not added when the same step has just created it (the search under the lock)', async () => {
      const step = await send(`${text}\n${text}`, [confirm(mix, 0), confirm(raisins, 1)]);
      expect(step.issues).toEqual([]);
      expect(await items()).toEqual([
        ['Изюм', text],
        ['Смесь', text],
      ]);
      expect(await created()).toEqual(['Изюм', 'Смесь']);
      expect(provider.calls).toBe(0);
    });

    it('is not put in place of the proposals when it appears during the call of the AI', async () => {
      provider.meanwhile = () => addProduct(mix);
      provider.reply = [entry(raisins), entry({ ru: 'Курага', en: 'Dried apricots', es: '' })];
      const { issues } = await send(text);
      expect(issues.map(({ kind, draft }) => [kind, draft?.nameRu])).toEqual([
        ['new', 'Изюм'],
        ['new', 'Курага'],
      ]);
      expect(await items()).toEqual([]);
    });

    it('is offered, not taken, when there is no draft', async () => {
      const card = await addProduct(mix);
      const { issues } = await send(text, [{ line: 0, ...divided }]);
      expect(issues.map(({ kind, cards }) => [kind, cards.map(({ id }) => id)])).toEqual([
        ['exact', [card.id]],
      ]);
      expect(await items()).toEqual([]);
      await send(text, [{ line: 0, ...divided, pick: { productId: card.id } }]);
      expect(await items()).toEqual([['Смесь', text]]);
      expect(provider.calls).toBe(0);
    });

    it('cards of its pieces are not added for a confirmed product', async () => {
      for (const names of PANTRY) await addProduct(names);
      const draft = { nameRu: 'Изюм', nameEn: 'Raisins', categoryId };
      const confirmation = { name: 'Milk, sugar', rejected: [], draft };
      // Only the mark of the division, without `single`.
      await send('Milk, sugar', [{ line: 0, divided: true, draft, confirmation }]);
      expect(await items()).toEqual([['Изюм', 'Milk, sugar']]);
    });

    it('AC-4: a card with both names of the confirmed draft is offered, nothing is created', async () => {
      await addProduct(mix);
      const card = await addProduct(raisins);
      const { issues } = await send(text, [confirm(raisins)]);
      expect(issues.map(({ kind, cards }) => [kind, cards.map(({ id }) => id)])).toEqual([
        ['exact', [card.id]],
      ]);
      expect(await items()).toEqual([]);
      expect(await created()).toEqual(['Изюм', 'Смесь']);
    });

    it('AC-4: a repeat with the same id adds nothing', async () => {
      await addProduct(mix);
      const requestId = newImportRequestId();
      const first = await send(text, [confirm(raisins)], { requestId });
      expect(await send(text, [confirm(raisins)], { requestId })).toEqual(first);
      expect(await items()).toEqual([['Изюм', text]]);
      expect(await created()).toEqual(['Изюм', 'Смесь']);
    });

    it('AC-4: without the mark of the division the line is that card, as before', async () => {
      await addProduct(mix);
      const { divided: _mark, ...unmarked } = confirm(raisins);
      expect((await send(text, [unmarked])).issues).toEqual([]);
      expect(await items()).toEqual([['Смесь', '2 l']]);
      expect(await created()).toEqual(['Смесь']);
    });
  });

  describe('AC-3: what the window sends about a product of a divided line', () => {
    const text = 'Milk 2 l; 500 g, Sugar';
    beforeEach(async () => {
      for (const names of PANTRY) await addProduct(names);
    });

    it('the line with the numbers of its products, in one step that is repeated', async () => {
      const requestId = newImportRequestId();
      const choices = [
        { line: 0, part: 0 },
        { line: 0, part: 1 },
        { line: 1, part: 1 },
      ];
      const both = `${text}\nMilk 2 l; 2. 5 kg Sugar`;
      const first = await send(both, choices, { requestId });
      expect(first).toMatchObject({ status: 200, issues: [] });
      expect(await send(both, choices, { requestId })).toEqual(first);
      expect(await items()).toEqual([
        ['Молоко', text],
        ['Сахар', '2. 5 kg'],
        ['Сахар', text],
      ]);
    });

    it('a new product, and a card taken for a product', async () => {
      const draft = { nameRu: 'Песок', nameEn: 'Sand', categoryId };
      const card = await addProduct({ ru: 'Кефир', en: 'Kefir', es: 'Kéfir' });
      const line = 'Kumquats 2 l; 500 g, Pomelos';
      const confirmation = { name: 'Pomelos', rejected: [], draft };
      await send(line, [
        { line: 0, part: 0, pick: { productId: card.id } },
        { line: 0, part: 1, draft, confirmation, note: 'fresh' },
      ]);
      expect(await items()).toEqual([
        ['Кефир', line],
        ['Песок', `${line}, fresh`],
      ]);
    });

    it('a window from before the release sends the pieces as lines, and they are accepted', async () => {
      expect((await send('Milk 2 l; 500 g\nSugar')).status).toBe(200);
      expect(await items()).toEqual([
        ['Молоко', '2 l, 500 g'],
        ['Сахар', null],
      ]);
    });

    it('the same id with the same product of another line is refused', async () => {
      const requestId = newImportRequestId();
      const choices = [{ line: 0, part: 1 }];
      expect((await send(text, choices, { requestId })).status).toBe(200);
      const other = await send('Milk 7 l; 500 g, Sugar', choices, { requestId });
      expect(other).toMatchObject({ status: 409, code: 'IMPORT_REUSED' });
      expect(await items()).toEqual([['Сахар', text]]);
    });

    it.each<[string, Choice[]]>([
      ['a product the line does not have', [{ line: 0, part: 2 }]],
      ['a negative number', [{ line: 0, part: -1 }]],
      ['a fraction', [{ line: 0, part: 0.5 }]],
      ['a text', [{ line: 0, part: '1' }]],
      ['the same product twice', [0, 0].map((part) => ({ line: 0, part }))],
      ['a product and the whole line', [{ line: 0, part: 0 }, { line: 0 }]],
      ['the whole line and a product', [{ line: 0 }, { line: 0, part: 0 }]],
    ])('%s is refused, and nothing is written', async (_name, choices) => {
      expect((await send(text, choices)).status).toBe(400);
      expect(await items()).toEqual([]);
    });

    it('AC-8: an addition over the limit is refused, and nothing is written', async () => {
      const note = 'холодное '.repeat(60).trim();
      const choices = [
        { line: 0, part: 0 },
        { line: 0, part: 1, note },
      ];
      expect((await send(text, choices)).status).toBe(400);
      expect(await items()).toEqual([]);
    });
  });
});
