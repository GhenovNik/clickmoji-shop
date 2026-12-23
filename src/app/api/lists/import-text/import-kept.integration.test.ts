// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import catalogue from '@/i18n/catalog-es.json';
import {
  newImportRequestId,
  type ImportIssue,
  type ImportLineChoice,
  type ImportReport,
} from '@/lib/import-request';
import { wordKey } from '@/lib/product-words';
import { lostNumbers, rearranged } from '@/test/kept-numbers';

// AC-11 of AGE-2096: nothing the person typed is lost, whatever way a line takes to a row of the
// list. The real route writes to a real PostgreSQL and the stored rows are read back. Only the AI
// provider and the session are faked. What a line consists of is counted here, by `tokens`, and not
// by a function of the import. Opt-in: set INTEGRATION_DATABASE_URL to a disposable, migrated
// database. KEPT_SEED repeats a run; a failure prints the seed. KEPT_NAMES is how many names of the
// catalogue are tried: some by default, "all" for every one of them.

const url = process.env.INTEGRATION_DATABASE_URL;
const SEED = Number(process.env.KEPT_SEED ?? 20961);
const { KEPT_NAMES = '40' } = process.env;

const provider = vi.hoisted(() => ({ calls: 0, reply: [] as unknown[], userId: '' }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async () => {
        provider.calls += 1;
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

type Language = 'ru' | 'en' | 'es';
const LANGUAGES: Language[] = ['ru', 'en', 'es'];
type Names = Record<Language, string>;
type Issue = ImportIssue & { addition?: string };

const fold = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/(?!\u0306)\p{M}/gu, '')
    .normalize('NFC');
/** Every word, every number, and a bar right behind a number. */
const tokens = (text: string): string[] =>
  fold(text).match(/[\p{L}\p{N}]+|(?<=[\d½oо]\s*)\|/gu) ?? [];
const isNumber = (token: string) => /[\p{N}|]/u.test(token);

// Words that name a product without being its stored name: the animal of a cut (FR-5) and a synonym
// of the search. A product made from an AI answer has no Spanish name of its own and is shown with
// the one of the dictionary.
const isSame = (typed: string, own: string) =>
  wordKey(typed) === wordKey(own) || (typed === 'свиная' && own === 'свинина');
const SHOWN = new Map(catalogue.map(({ ru, en, es }) => [`${ru}|${en}`, es]));

/** The closed list of FR-9: the marker of the list, "x" before a count, and the links in `lost`. */
const withoutSigns = (line: string) =>
  line.replace(/^\s*(?:[-•]|\d+[.)])\s+/u, '').replace(/(?<!\p{L})[x×х]\s*(?=\d)/giu, ' ');
/** The words of a line that are neither in the notes nor in the names of the products it became. */
function lost(line: string, notes: string[], products: string[][]): string[] {
  const typed = tokens(withoutSigns(line));
  const inNotes = tokens(notes.join(' '));
  const missing = typed.filter((token) => {
    const at = inNotes.indexOf(token);
    if (at >= 0) inNotes.splice(at, 1);
    return at < 0;
  });
  // A product is named in one language at a time; every word of the name counts once.
  const named = products.reduce<string[][]>(
    (all, names) => all.flatMap((one) => names.map((name) => [...one, ...tokens(name)])),
    [[]]
  );
  const rests = named.map((names) => {
    const left = [...names];
    return missing.filter((token) => {
      // `lostNumbers` looks at them, with their signs and in their order.
      if (isNumber(token)) return false;
      const at = left.findIndex((word) => isSame(token, word));
      if (at >= 0) left.splice(at, 1);
      return at < 0 && !/^(?:of|del?)$/.test(token);
    });
  });
  return rests.reduce((best, rest) => (rest.length < best.length ? rest : best));
}

const WORDS: Record<
  Language,
  {
    products: Names[];
    extra: string;
    amounts: string[];
    misread: string[];
    taste: string;
    inName: string;
  }
> = {
  ru: {
    products: [
      { ru: 'Молоко', en: 'Milk', es: 'Leche' },
      { ru: 'Соль морская', en: 'Sea salt', es: 'Sal marina' },
    ],
    extra: 'фермерское',
    amounts: [
      '2 л',
      '1/2 стакана',
      '2–3 шт',
      '1,5 кг',
      '600 г',
      '7',
      '2 л 3 л',
      '1 1/2 л',
      '3.2',
      '1 200 мл',
      '7 901 234 мл',
    ],
    misread: ['5OO мл', '2OO г'],
    taste: 'по вкусу',
    inName: '3 в 1',
  },
  en: {
    products: [
      { ru: 'Молоко', en: 'Milk', es: 'Leche' },
      { ru: 'Соль морская', en: 'Sea salt', es: 'Sal marina' },
    ],
    extra: 'organic',
    amounts: [
      '2 l',
      '1/2 cup',
      '2–3 pcs',
      '1.5 kg',
      '600 g',
      '7',
      '2 l 3 l',
      '1 1/2 l',
      '3.2',
      '1 200 ml',
      '7 901 234 ml',
    ],
    misread: ['5OO ml', '2OO g'],
    taste: 'to taste',
    inName: '3 in 1',
  },
  es: {
    products: [
      { ru: 'Молоко', en: 'Milk', es: 'Leche' },
      { ru: 'Соль морская', en: 'Sea salt', es: 'Sal marina' },
    ],
    extra: 'fresca',
    amounts: [
      '2 l',
      '1/2 taza',
      '2–3 uds',
      '1,5 kg',
      '600 g',
      '7',
      '2 l 3 l',
      '1 1/2 l',
      '3.2',
      '1 200 ml',
      '7 901 234 ml',
    ],
    misread: ['5OO ml', '2OO g'],
    taste: 'al gusto',
    inName: '3 en 1',
  },
};
const PORK: Names = { ru: 'Свинина', en: 'Pork', es: 'Cerdo' };
const NECK: Names = { ru: 'Шея', en: 'Neck', es: 'Cuello' };
const CUT: Names = { ru: 'свиная шея', en: 'pork neck', es: 'cuello de cerdo' };
const OTHER: Names = { ru: 'Гречка', en: 'Buckwheat', es: 'Trigo sarraceno' };
const FRESH: Names = { ru: 'Свежее', en: 'Fresh', es: 'Fresco' };
const each = (change: (language: Language) => string): Names => ({
  ru: change('ru'),
  en: change('en'),
  es: change('es'),
});

/** The same numbers for the same seed. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
  return {
    chance: (part: number) => next() < part,
    of: <T>(list: T[]) => list[Math.floor(next() * list.length)],
  };
}
type Dice = ReturnType<typeof dice>;

const permutations = <T>(list: T[]): T[][] =>
  list.length < 2
    ? [list]
    : list.flatMap((one, at) => permutations(list.toSpliced(at, 1)).map((rest) => [one, ...rest]));

const filled = (start: string, end: string, length: number) =>
  `${start} (${'ж'.repeat(length - start.length - end.length - 4)}) ${end}`;
const LINES: Record<string, (name: string, language: Language, roll: Dice) => string> = {
  'without a quantity': (name) => name,
  'a quantity': (name, language, { of, chance }) => {
    const amount = of(WORDS[language].amounts);
    return chance(0.5) ? `${name} ${amount}` : `${amount} ${name}`;
  },
  'a repeated number': (name, language, { of }) => {
    const amount = of([...WORDS[language].amounts, ...WORDS[language].misread]);
    return `${name} ${amount} ${amount}`;
  },
  'three misread numbers': (name, language) => {
    const [one, two] = WORDS[language].misread;
    return `${one} ${name} (${two}) ${one}`;
  },
  'a bar for the letter l': (name, _language, { of }) =>
    of([`${name} 2 |`, `2 | ${name}`, `${name} 1/2|`]),
  'a one for the letter l': (name) => `${name} 21`,
  'nested brackets': (name, language, { of }) =>
    `${name} (${WORDS[language].extra} (${of(WORDS[language].amounts)})) ${of(WORDS[language].misread)}`,
  'an unclosed bracket': (name, language, { of }) =>
    `${name} (${of(WORDS[language].amounts)}, ${WORDS[language].taste}`,
  'a number of the name': (name, language, { of }) =>
    `${name} ${WORDS[language].inName} ${of(WORDS[language].amounts)}`,
  'one more word': (name, language, { of }) =>
    `${name} ${WORDS[language].extra} ${of(WORDS[language].amounts)}`,
  'the name twice': (name, language, { of }) => `${name} ${name} ${of(WORDS[language].amounts)}`,
  'a marker and a sign': (name, language, { of }) =>
    of([`- ${name} x 3`, `1. ${name} — ${WORDS[language].taste}`, `3 x ${name}`]),
  'two products': (name, language, { of }) =>
    `${name} ${of(WORDS[language].misread)}, ${OTHER[language]} ${of(WORDS[language].amounts)}`,
  '1000 characters': (name, language, { of }) => filled(name, of(WORDS[language].amounts), 1000),
  '1001 characters': (name, language, { of }) => filled(name, of(WORDS[language].amounts), 1001),
  '2000 characters': (name, language, { of }) => filled(name, of(WORDS[language].misread), 2000),
};

const OTHER_UNIT: Names = { ru: 'кг', en: 'oz', es: 'mg' };
type Card = { product: Names; variant?: Names };
/** The line itself as a name; a long one gives only the name. */
const namedAs = (own: Names, language: Language, text: string) =>
  each((one) => (text.length > 200 ? own[one] : text.replaceAll(own[language], own[one])));
const CARDS: Record<string, (own: Names, language: Language, text: string) => Card> = {
  'the same name': (own) => ({ product: own }),
  'the same name with a number': (own, language) => ({
    product: each((one) => `${own[one]} ${WORDS[language].misread[0]}`),
  }),
  'a part of the words': (own) => ({ product: each((one) => own[one].split(' ')[0]) }),
  'more words': (own) => ({ product: each((one) => `${own[one]} ${WORDS[one].extra}`) }),
  'another product': () => ({ product: OTHER }),
  'a variant': (own) => ({ product: own, variant: FRESH }),
  'the animal of a cut': () => ({ product: PORK }),
  'the variant of a cut': () => ({ product: PORK, variant: NECK }),
  // The search finds these by the same words and numbers, whatever their order.
  'the numbers of the line': (own, language, text) => ({ product: namedAs(own, language, text) }),
  'its numbers rearranged': (own, language, text) => ({
    product: namedAs(own, language, rearranged(text)),
  }),
  'its numbers rearranged in a variant': (own, language, text) => ({
    product: own,
    variant: each(() => rearranged(text.slice(-20).replaceAll(own[language], '')).trim() || 'X'),
  }),
  'its numbers in one language only': (own, language, text) => ({
    product: { ...own, ru: namedAs(own, language, text).ru },
  }),
  'the number with its unit in one language only': (own, language, text) => ({
    product: each((one) => {
      const name = namedAs(own, language, text)[one];
      return one === language ? name : name.replace(/(\d)(?: \p{L}+)?$/u, `$1 ${OTHER_UNIT[one]}`);
    }),
  }),
  'the beginning of its number': (own, _language, text) => ({
    product: each((one) => `${own[one]} ${text.match(/\d+/)?.[0] ?? ''}`.trim()),
  }),
};

const WAYS = [
  'written by itself, else the card is taken',
  'a taken card',
  'a taken card, an empty note from the window',
  'a taken card, half a note from the window',
  'a new product',
  'a new product from an AI answer without a note',
  'a new product from an AI answer that adds to the note',
  'a new product from an AI answer with half of the note',
  'a card beside an AI answer that adds to the note',
  'an AI answer with two products',
] as const;
type Way = (typeof WAYS)[number];

describe.skipIf(!url)('FR-9: a written row keeps the line, on PostgreSQL', () => {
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
    const order = 4_000_000 + Math.floor(Math.random() * 1_000_000);
    const category = { name: `Полка ${tag}`, nameEn: `Shelf ${tag}`, emoji: '🧺', order };
    categoryId = (await db.category.create({ data: category })).id;
  }, 60_000);
  const cleanup = async () => {
    await db.product.deleteMany({ where: { categoryId } });
    await db.user.deleteMany({ where: { email: { endsWith: `-${tag}@example.test` } } });
  };
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await cleanup();
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });
  let users = 0;
  const newUser = async () => {
    const email = `kept-${(users += 1)}-${tag}@example.test`;
    provider.userId = (await db.user.create({ data: { email } })).id;
    listId = (await db.list.create({ data: { userId: provider.userId, name: 'Покупки' } })).id;
    provider.calls = 0;
    provider.reply = [];
  };
  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await newUser();
  });

  const addProduct = ({ product, variant }: Card) =>
    db.product.create({
      data: {
        name: product.ru,
        nameEn: product.en,
        nameEs: product.es,
        emoji: '',
        categoryId,
        isGlobal: false,
        createdById: provider.userId,
        ...(variant && {
          variants: {
            create: { name: variant.ru, nameEn: variant.en, nameEs: variant.es, emoji: '' },
          },
        }),
      },
      include: { variants: true },
    });
  const pickOf = ({ id, variants }: Awaited<ReturnType<typeof addProduct>>) => ({
    pick: { productId: id, variantId: variants[0]?.id ?? null },
  });
  type Choice = Omit<ImportLineChoice, 'line'>;
  async function send(
    text: string,
    choice?: Choice,
    language: Language = 'ru',
    requestId = newImportRequestId()
  ) {
    const response = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${language}` },
        body: JSON.stringify({
          listId,
          requestId,
          text,
          ...(choice && { choices: [{ line: 0, ...choice }] }),
        }),
      })
    );
    const body = await response.json();
    const results: ImportReport = body.results ?? { added: [], created: [], unresolved: [] };
    return {
      status: response.status,
      error: body.error as string,
      issues: results.unresolved as Issue[],
    };
  }
  const rows = async () => {
    const items = await db.item.findMany({
      where: { listId },
      include: { product: true, variant: true },
      // Rows of one step may share a millisecond.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return items.map(({ product, variant, note }) => {
      const of = (one: { name: string; nameEn: string; nameEs: string | null }) =>
        [one.name, one.nameEn, one.nameEs ?? SHOWN.get(`${one.name}|${one.nameEn}`)].filter(
          (name) => !!name
        ) as string[];
      const own = of(product);
      const both = variant ? of(variant).flatMap((name) => own.map((one) => `${one} ${name}`)) : [];
      /** What a person may see in a list: the variant always stands with its product. */
      const shown = variant ? both : own;
      return { note, name: product.name, names: [...own, ...both], shown };
    });
  };
  const notes = async () => (await rows()).map(({ note }) => note);
  /** What the window echoes: the addition of the AI, or a whole note, as an older window does. */
  const echo = (issue: Issue): Choice => {
    const note = issue.addition ?? issue.note;
    return { ...(issue.single && { single: true }), ...(note && { note }) };
  };
  const reject = (issue: Issue): Choice => ({
    ...echo(issue),
    ...(issue.draft && { draft: issue.draft }),
    confirmation: {
      name: issue.name,
      rejected: [
        ...issue.rejected,
        ...issue.cards.map((card) => card.matchedVariant?.id ?? card.id),
      ],
      ...(issue.draft && { draft: issue.draft }),
    },
  });
  /** Presses "another product" until the AI has answered; the line may be written before that. */
  async function askAi(text: string, language: Language): Promise<Issue[]> {
    let answer = await send(text, undefined, language);
    for (let step = 0; step < 3 && provider.calls === 0 && answer.issues.length > 0; step += 1) {
      const [issue] = answer.issues;
      const one: Choice = issue.kind === 'split' ? { single: true } : reject(issue);
      answer = await send(text, one, language);
    }
    return answer.issues;
  }
  const entry = (names: Names, note?: string) => ({
    line: 1,
    nameRu: names.ru,
    nameEn: names.en,
    categoryName: `Shelf ${tag}`,
    ...(note && { note }),
  });

  const TEA: Names = { ru: 'Чай', en: 'Tea', es: 'Té' };
  type Row = Awaited<ReturnType<typeof rows>>[number];
  /** What one import of a line has written; `pieces` when the rules divided the line. */
  type Written = { rows: Row[]; pieces?: Array<{ of: string; text: string }>; how?: string };
  /** An AI answer with several products in every order: any one of them confirmed alone, and all. */
  async function takeSeveral(text: string, products: Names[], language: Language, note?: string) {
    const all: Written[] = [];
    for (const order of permutations(products)) {
      for (const only of [...products, null]) {
        await newUser();
        provider.reply = order.map((names) => entry(names, names === products[0] ? note : ''));
        for (const issue of await askAi(text, language)) {
          if (only && issue.draft?.nameRu !== only.ru) continue;
          // The product created a moment ago may be offered for the next one: it is another product.
          let open: Issue | undefined = issue;
          for (let step = 0; step < 3 && open; step += 1) {
            [open] = (await send(open.text, reject(open), language)).issues;
          }
        }
        const written = await rows();
        const wanted = (only ? [only] : order).map(({ ru }) => ru);
        if (only) expect(written.map(({ name }) => name)).toEqual(wanted);
        all.push({
          rows: written,
          how: `answer ${order.map(({ ru }) => ru).join(', ')}, confirmed ${wanted.join(', ')}`,
        });
      }
    }
    return all;
  }

  /** Takes a line the given way; the first answer says which way it could only take, if another. */
  async function take(
    way: Way,
    text: string,
    card: Card,
    language: Language
  ): Promise<[string, Written[]]> {
    if (way === 'an AI answer with two products') {
      const [amount = ''] = text.match(/\d[^\s,()]*/u) ?? [];
      const all = await takeSeveral(text, [card.product, TEA], language, amount);
      return [card.variant ? 'a new product has no variant' : 'two created', all];
    }
    const how = await takeOnce(way, text, card, language);
    const written = await rows();
    if (written.length < 2) return [how, [{ rows: written }]];
    // Only the line of two products is divided, and its pieces are known without the parser.
    const [first, second] = text.split(', ');
    const pieces = [
      { of: card.product.ru, text: first },
      { of: OTHER.ru, text: second },
    ];
    return ['divided by the rules', [{ rows: written, pieces }]];
  }
  /** Every written item answers for the whole line, or for its own piece of a divided one. */
  function losses(text: string, { rows: written, pieces, how }: Written): string[] {
    if (written.length === 0) return ['nothing written'];
    const missing = written.flatMap(({ name, note, names, shown }) => {
      const own = pieces ? pieces.find((piece) => piece.of === name)?.text : text;
      const left =
        own === undefined
          ? ['its piece']
          : [
              ...lost(own, [note ?? ''], [names]),
              ...lostNumbers(withoutSigns(own), note ?? '', shown.map(withoutSigns)),
            ];
      return left.length > 0
        ? [`${name} | ${note?.slice(0, 60)}: lost ${left.join(' ').slice(0, 60)}`]
        : [];
    });
    if (pieces) {
      const notes = written.map(({ note }) => note ?? '');
      const left = lost(
        text,
        notes,
        written.map(({ names }) => names)
      );
      if (left.length > 0) missing.push(`together: lost ${left.join(' ').slice(0, 60)}`);
    }
    return missing.map((one) => (how ? `${how} -> ${one}` : one));
  }

  async function takeOnce(way: Way, text: string, card: Card, language: Language): Promise<string> {
    const [amount = ''] = text.match(/\d[^\s,()]*/u) ?? [];
    if (way.startsWith('a taken card') || way.startsWith('written by itself')) {
      const pick = pickOf(await addProduct(card));
      if (way.startsWith('written by itself')) {
        // Both products of a line have a card, so the rules may divide it.
        if (text.includes(`, ${OTHER[language]} `) && card.product !== OTHER) {
          await addProduct({ product: OTHER });
        }
        await send(text, undefined, language);
        if ((await rows()).length > 0) return 'by itself';
        await send(text, pick, language);
        return 'no exact card, so it is taken';
      }
      const note = way.includes('an empty') ? '' : way.includes('half') ? amount : undefined;
      await send(text, { ...pick, ...(note !== undefined && { note }) }, language);
      return 'taken';
    }
    if (way === 'a new product') {
      const draft = { nameRu: card.product.ru, nameEn: card.product.en, categoryId };
      const seen = await send(text, { single: true, draft }, language);
      await send(text, reject(seen.issues[0]), language);
      return card.variant ? 'a new product has no variant' : 'created';
    }
    if (way === 'a card beside an AI answer that adds to the note') {
      const pick = pickOf(await addProduct(card));
      provider.reply = [entry({ ru: 'Чай', en: 'Tea', es: 'Té' }, `${amount}, холодный`)];
      const [issue] = await askAi(text, language);
      if (!issue) return 'an exact card goes before the AI';
      await send(text, { ...echo(issue), ...pick }, language);
      return 'taken';
    }
    const note = way.includes('adds') ? `${amount}, холодный` : way.includes('half') ? amount : '';
    provider.reply = [entry(card.product, note)];
    for (const issue of await askAi(text, language)) {
      await send(issue.text, reject(issue), language);
    }
    return card.variant ? 'a new product has no variant' : 'created';
  }

  it(`holds for every line × card × way (seed ${SEED})`, async () => {
    const roll = dice(SEED);
    const problems: string[] = [];
    const taken: Record<string, Record<string, number>> = {};
    let [tried, imports, items] = [0, 0, 0];
    for (const [shape, write] of Object.entries(LINES)) {
      for (const [kind, make] of Object.entries(CARDS)) {
        for (const way of WAYS) {
          const language = roll.of(LANGUAGES);
          const own = kind.endsWith('of a cut') ? CUT : roll.of(WORDS[language].products);
          const text = write(own[language], language, roll);
          const card = make(own, language, text);
          await newUser();
          const [result, written] = await take(way, text, card, language);
          tried += 1;
          imports += written.length;
          items += written.reduce((sum, one) => sum + one.rows.length, 0);
          taken[way] ??= {};
          taken[way][result] = (taken[way][result] ?? 0) + 1;
          const left = written.flatMap((one) => losses(text, one));
          if (left.length > 0) {
            problems.push(
              `${language}, ${shape}, ${kind}, ${way}: "${text.slice(0, 60)}" -> ${left.length}: ${left[0]}`
            );
          }
        }
      }
      await cleanup();
    }
    console.info(
      `FR-9, seed ${SEED}: ${tried} lines, ${imports} imports, ${items} items`,
      JSON.stringify(taken, null, 1)
    );
    expect(tried).toBe(Object.keys(LINES).length * Object.keys(CARDS).length * WAYS.length);
    expect({ seed: SEED, count: problems.length, first: problems.slice(0, 25) }).toEqual({
      seed: SEED,
      count: 0,
      first: [],
    });
  }, 900_000);

  it(`holds for the names of the catalogue: ${KEPT_NAMES} (seed ${SEED})`, async () => {
    const roll = dice(SEED);
    const count = KEPT_NAMES === 'all' ? catalogue.length : Number(KEPT_NAMES);
    const every = Math.floor(catalogue.length / count);
    const names = catalogue.filter((_, at) => at % every === 0).slice(0, count);
    const kinds = [
      'the same name',
      ...Object.keys(CARDS).filter((kind) => / its? |of the/.test(` ${kind}`)),
    ];
    const problems: string[] = [];
    let items = 0;
    for (const [at, { ru, en, es }] of names.entries()) {
      const own: Names = { ru, en, es };
      for (const way of WAYS.filter((one) => one !== 'an AI answer with two products')) {
        const language = roll.of(LANGUAGES);
        const text = `${own[language]} ${roll.of(WORDS[language].amounts)}`;
        const card = CARDS[roll.of(kinds)](own, language, text);
        await newUser();
        const [, written] = await take(way, text, card, language);
        items += written.reduce((sum, one) => sum + one.rows.length, 0);
        // Only the numbers, with their signs and in their order. A name of the catalogue may be known by
        // a synonym or a cut ("costillas" are "ribs"), and the plain folding of `lost` would call its
        // word lost; the words are checked above, with names whose synonyms are known.
        const all = written.flatMap((one) => one.rows);
        if (all.length === 0) problems.push(`${language}, ${way}: "${text}" -> nothing written`);
        for (const { note, shown } of all) {
          const left = lostNumbers(withoutSigns(text), note ?? '', shown.map(withoutSigns)).join(
            ' '
          );
          if (!left) continue;
          problems.push(
            `${language}, ${way}: "${text}" + "${card.product[language]}" -> "${note}": lost ${left}`
          );
        }
      }
      if (at % 20 === 19) await cleanup();
    }
    console.info(`FR-9, names of the catalogue: ${names.length}, items: ${items}`);
    expect({ count: problems.length, first: problems.slice(0, 25) }).toEqual({
      count: 0,
      first: [],
    });
  }, 3_600_000);

  const only = (name: string): Card => ({ product: { ru: name, en: name, es: name } });

  describe('the examples of the review of 1ccc625: the numbers of the card in another order', () => {
    const units: Record<Language, string> = { ru: 'л', en: 'l', es: 'l' };
    const cases = LANGUAGES.flatMap((language) =>
      [
        ['1,5 l', '5,1 l'],
        ['1/2', '2/1'],
        ['2–3', '3–2'],
        ['2 l 3 l', '3 l 2 l'],
        ['3.2', '2.3'],
      ].map((pair) => {
        const [typed, own] = pair.map((one) => one.replaceAll('l', units[language]));
        return [language, typed, own] as const;
      })
    );
    const milk = WORDS.ru.products[0];
    it.each(cases)('%s: "%s" on a card with "%s"', async (language, typed, own) => {
      const text = `${milk[language]} ${typed}`;
      const note = text;
      const card = await addProduct({ product: each((one) => `${milk[one]} ${own}`) });
      // The search finds the card by itself, a person takes it, the AI names it, the rules divide.
      await send(text, undefined, language);
      await send(text, pickOf(card), language);
      expect(await notes()).toEqual([note, note]);
      expect(provider.calls).toBe(0);
      await addProduct({ product: OTHER });
      await send(`${text}; ${OTHER[language]} 7`, undefined, language);
      expect((await notes()).slice(2)).toEqual([note, '7']);

      await newUser();
      const variant = await addProduct({ product: milk, variant: each(() => own) });
      await send(text, pickOf(variant), language);
      expect(await notes()).toEqual([note]);

      await newUser();
      provider.reply = [
        entry(
          each((one) => `${milk[one]} ${own}`),
          own
        ),
      ];
      for (const issue of await askAi(text, language)) {
        await send(issue.text, reject(issue), language);
      }
      expect((await notes())[0]?.startsWith(`${note}, `)).toBe(true);
    });
  });

  describe('the examples of the review of d05041e: a quantity is one piece', () => {
    const milk = WORDS.ru.products[0];
    const unit: Names = { ru: 'мл', en: 'ml', es: 'ml' };
    const numbered = (own: string) => each((one) => `${milk[one]} ${own}`);
    const same = (own: string) => each(() => own);
    const thousands = LANGUAGES.flatMap((language) =>
      ['1 200', '1 250', '2 345', '7 901 234', '1 000'].map((number) => {
        const [first] = number.split(' ');
        const quantity = `${number} ${unit[language]}`;
        return [language, quantity, numbered(first), same(first)] as const;
      })
    );
    const units = LANGUAGES.map((language) => {
      const two: Names = { ru: '2 кг', en: '2 l', es: '2 g' };
      return [language, two[language], each((one) => `${milk[one]} ${two[one]}`), two] as const;
    });
    // The language of the list decides which name is shown, so the note must do for all of them.
    const expectAll = async (text: string, expected: Array<string | null>) => {
      const written = await rows();
      expect(written.map(({ note }) => note)).toEqual(expected);
      const lose = written.flatMap(({ note, shown }) => lostNumbers(text, note ?? '', shown));
      expect(lose).toEqual([]);
    };

    it.each([...thousands, ...units])('%s: %s beside %j', async (language, quantity, own, half) => {
      const text = `${milk[language]} ${quantity}`;
      const card = pickOf(await addProduct({ product: own }));
      // The search finds the card by itself; a person takes it; a window sends an old note back.
      await send(text, undefined, language);
      await send(text, card, language);
      await send(text, { ...card, note: '' }, language);
      await send(text, { ...card, note: quantity }, language);
      await expectAll(text, Array(4).fill(text));
      await send(text, { ...card, note: `${quantity}, cold` }, language);
      expect((await notes()).at(-1)).toBe(`${text}, cold`);

      // The same request again gives the same answer and writes nothing.
      const id = newImportRequestId();
      const before = (await rows()).length;
      const first = await send(text, card, language, id);
      expect(await send(text, card, language, id)).toEqual(first);
      expect((await notes()).slice(before)).toEqual([text]);

      // The number is in the variant.
      await newUser();
      await send(text, pickOf(await addProduct({ product: milk, variant: half })), language);
      await expectAll(text, [text]);

      // A new product, by the AI and by the person.
      await newUser();
      provider.reply = [entry(own)];
      for (const issue of await askAi(text, language)) {
        await send(issue.text, reject(issue), language);
      }
      await expectAll(text, [text]);
      expect(provider.calls).toBe(1);
      await newUser();
      const draft = { nameRu: own.ru, nameEn: own.en, categoryId };
      const seen = await send(text, { single: true, draft }, language);
      await send(text, reject(seen.issues[0]), language);
      await expectAll(text, [text]);
    });

    it.each(units)('%s: %s in a part of a divided line', async (language, quantity, own) => {
      await addProduct({ product: own });
      await addProduct({ product: OTHER });
      const text = `${milk[language]} ${quantity}`;
      await send(`${text}; ${OTHER[language]} 1 200 ${unit[language]}`, undefined, language);
      expect(await notes()).toEqual([text, `1 200 ${unit[language]}`]);
    });

    it.each(LANGUAGES)('%s: a cut, with a number in the name and without', async (language) => {
      const text = `${CUT[language]} 1 200 g`;
      const own = each((one) => `${CUT[one]} 1`);
      await send(text, pickOf(await addProduct({ product: own })), language);
      await send(text, pickOf(await addProduct({ product: PORK, variant: same('1') })), language);
      await expectAll(text, [text, text]);
      await send(text, pickOf(await addProduct({ product: CUT })), language);
      expect((await notes()).at(-1)).toBe('1 200 g');
    });

    it.each(LANGUAGES)('%s: thousands beside a name without a number', async (language) => {
      const card = pickOf(await addProduct({ product: milk }));
      const typed = ['1 000', '1 020', '1 200', '7 901 234'].map(
        (one) => `${one} ${unit[language]}`
      );
      for (const one of typed) await send(`${milk[language]} ${one}`, card, language);
      expect(await notes()).toEqual(typed);
    });

    it('a name that is the line in every language needs no note', async () => {
      for (const own of [same('7 Up'), { ru: 'Омега 3', en: 'Omega 3', es: 'Omega 3' }]) {
        const card = pickOf(await addProduct({ product: own }));
        for (const language of LANGUAGES) await send(own[language], card, language);
      }
      expect(await notes()).toEqual(Array(6).fill(null));
    });
  });

  describe('the examples of the review of b98d47e', () => {
    it.each<[string, Language, string, string, string | null]>([
      ['B1', 'ru', 'Молоко 5OO мл 5OO мл', 'Молоко 5OO мл', 'Молоко 5OO мл 5OO мл'],
      ['B1', 'en', 'Milk 5OO ml 5OO ml', 'Milk 5OO ml', 'Milk 5OO ml 5OO ml'],
      ['B1', 'es', 'Leche 5OO ml 5OO ml', 'Leche 5OO ml', 'Leche 5OO ml 5OO ml'],
      [
        'B1, different numbers',
        'ru',
        'Молоко 5OO мл 2OO мл',
        'Молоко 5OO мл',
        'Молоко 5OO мл 2OO мл',
      ],
      ['one number', 'ru', 'Молоко 5OO мл', 'Молоко 5OO мл', null],
      ['another word', 'ru', 'Молоко фермерское 1 л', 'Молоко', 'Молоко фермерское 1 л'],
      ['a number of the name', 'ru', 'Кофе 3 в 1', 'Кофе', 'Кофе 3 в 1'],
      ['a bar', 'en', 'Milk 2 |', 'Milk', '2 |'],
      ['a one', 'es', 'Leche 21', 'Leche', '21'],
    ])('%s, %s: "%s" + a taken "%s"', async (_name, language, text, card, note) => {
      await send(text, pickOf(await addProduct(only(card))), language);
      expect(await notes()).toEqual([note]);
    });

    it('B1: with a variant', async () => {
      const card = { product: each(() => 'Молоко 5OO мл'), variant: each(() => 'Козье') };
      await send('Молоко 5OO мл 5OO мл', pickOf(await addProduct(card)));
      expect(await notes()).toEqual(['Молоко 5OO мл 5OO мл']);
    });

    it('B1: with a new product of the AI', async () => {
      provider.reply = [entry({ ru: 'Молоко 5OO мл', en: 'Milk', es: 'Leche' }, '5OO мл')];
      const [issue] = await askAi('Молоко 5OO мл 5OO мл', 'ru');
      expect(issue.note).toBe('Молоко 5OO мл 5OO мл');
      await send(issue.text, reject(issue));
      expect(await notes()).toEqual(['Молоко 5OO мл 5OO мл']);
    });

    const long = (length: number) => filled('Молоко', '2 л', length);
    it.each([1000, 1001, 1063, 2000])('B2: a line of %i characters + a card', async (length) => {
      const text = long(length);
      expect(text).toHaveLength(length);
      await send(text, pickOf(await addProduct(only('Молоко'))));
      expect(await notes()).toEqual([length > 1000 ? text : text.slice(8).replace(') ', ', ')]);
    });
    it('B2: a line of 2001 characters is refused and nothing is written', async () => {
      const { status, error } = await send(long(2001), pickOf(await addProduct(only('Молоко'))));
      expect([status, error]).toEqual([400, 'Текст слишком длинный: не больше 2000 символов']);
      expect(await rows()).toEqual([]);
    });

    describe.each([
      ['Молоко (5OO мл) 2OO мл', 'Молоко', '5OO мл', '5OO мл, 2OO мл'],
      ['Молоко (5OO мл) 5OO мл', 'Молоко', '5OO мл', '5OO мл, 5OO мл'],
      ['(5OO г) свиная шея 2OO г', 'Свинина', '5OO г', '5OO г, шея, 2OO г'],
    ])('N1: "%s" keeps its order before what the AI adds', (text, name, repeated, own) => {
      const note = `${own}, охлаждённая`;
      it('on a card taken after the answer', async () => {
        const pick = pickOf(await addProduct(only(name)));
        provider.reply = [entry({ ru: 'Чай', en: 'Tea', es: 'Té' }, `${repeated}, охлаждённая`)];
        const [issue] = await askAi(text, 'ru');
        await send(text, { ...echo(issue), ...pick });
        expect(await notes()).toEqual([note]);
      });
      it('on a new product', async () => {
        provider.reply = [entry({ ru: name, en: 'New', es: 'Nuevo' }, `${repeated}, охлаждённая`)];
        const [issue] = await askAi(text, 'ru');
        expect(issue.note).toBe(note);
        await send(text, reject(issue));
        expect(await notes()).toEqual([note]);
      });
    });
  });

  it.each([
    ['none', undefined],
    ['an empty one', ''],
    ['a part of it', '2 л'],
    ['a whole one, as an older window sends', '2 л, 1OO г, холодное'],
    ['another one', '7 кг'],
  ])('the note of the window cannot replace the line: %s', async (_name, note) => {
    const pick = pickOf(await addProduct(only('Молоко')));
    await send('Молоко 2 л (1OO г)', { ...pick, ...(note !== undefined && { note }) });
    const added = { '2 л, 1OO г, холодное': ', холодное', '7 кг': ', 7 кг' }[note ?? ''] ?? '';
    expect(await notes()).toEqual([`2 л, 1OO г${added}`]);
  });

  it('a window of the version before `addition` sends back the note: nothing is lost or doubled', async () => {
    const formerly = ({ draft, note, ...issue }: Issue): Choice =>
      reject({ ...issue, draft, addition: note });
    const pick = pickOf(await addProduct({ product: { ru: 'Кефир', en: 'Kefir', es: 'Kéfir' } }));
    provider.reply = [entry(TEA, 'без лактозы')];
    const [issue] = await askAi('Холодный чай 2 л', 'ru');
    await send(issue.text, { note: issue.note, ...pick });
    await send(issue.text, formerly(issue));
    // A proposal without a draft: its category is unknown.
    await newUser();
    provider.reply = [{ ...entry(TEA, 'без лактозы'), categoryName: 'Nowhere' }];
    const own = pickOf(await addProduct({ product: { ru: 'Кефир', en: 'Kefir', es: 'Kéfir' } }));
    const [bare] = await askAi('Холодный чай 2 л', 'ru');
    expect([bare.draft, bare.note, bare.addition]).toEqual([
      undefined,
      '2 л, без лактозы',
      'без лактозы',
    ]);
    await send(bare.text, { note: bare.note, ...own });
    expect(await notes()).toEqual(['Холодный чай 2 л, без лактозы']);
  });

  // AC-12. Every name is written by the route itself, without a question and without the AI.
  describe('AC-12: a number that belongs to the name', () => {
    const NUMBERED: Names[] = [
      { ru: '7 Up', en: '7 Up', es: '7 Up' },
      { ru: '7 Up Zero', en: '7 Up Zero', es: '7 Up Zero' },
      { ru: 'Diet 7 Up', en: 'Diet 7 Up', es: 'Diet 7 Up' },
      { ru: '7 Days', en: '7 Days', es: '7 Days' },
      { ru: 'Кофе 3 в 1', en: 'Coffee 3 in 1', es: 'Café 3 en 1' },
      { ru: 'Формула 1', en: 'Formula 1', es: 'Fórmula 1' },
      { ru: 'Омега 3 6 9', en: 'Omega 3 6 9', es: 'Omega 3 6 9' },
      { ru: 'Пицца 4 сыра', en: '4 cheese pizza', es: 'Pizza 4 quesos' },
      { ru: '5 злаков', en: '5 cereals', es: '5 cereales' },
      { ru: 'Мука 00', en: 'Flour 00', es: 'Harina 00' },
      { ru: 'Витамин B12', en: 'Vitamin B12', es: 'Vitamina B12' },
      { ru: 'Шоколад 70%', en: 'Chocolate 70%', es: 'Chocolate amargo 70%' },
    ];
    // The rest say "3 in 1" and "5 cereals" in their own words, and the note repeats the name.
    const SAME_EVERYWHERE = ['7 Up', '7 Up Zero', 'Diet 7 Up', '7 Days'].concat(
      ['Formula 1', 'Omega 3 6 9', 'Flour 00', 'Vitamin B12', 'Chocolate 70%'] // each number alone
    );
    const shapes: Array<[string, (name: string, amount: string) => string]> = [
      ['the name', (name) => name],
      ['a quantity behind', (name, amount) => `${name} ${amount}`],
      ['a quantity in front', (name, amount) => `${amount} ${name}`],
      ['a dash', (name, amount) => `${name} - ${amount}`],
      ['a count', (name) => `${name} 2`],
      ['a bracket', (name, amount) => `${name} (${amount})`],
    ];
    const milk: Record<Language, [string, string]> = {
      ru: ['Молоко', '2 л'],
      en: ['Milk', '2 l'],
      es: ['Leche', '2 l'],
    };

    // A test that is out of time goes on running: without `signal` it would empty the list of the next.
    it.for(LANGUAGES)(
      '%s: alone and beside milk',
      { timeout: 300_000 },
      async (language, { signal }) => {
        const amount = language === 'ru' ? '500 г' : '500 g';
        await addProduct({ product: WORDS.ru.products[0] });
        for (const names of NUMBERED) {
          signal.throwIfAborted();
          await addProduct({ product: names });
        }
        const [first, own] = milk[language];
        const problems: string[] = [];
        for (const names of NUMBERED) {
          for (const [shape, write] of shapes) {
            const text = write(names[language], amount);
            const note = shape === 'the name' && SAME_EVERYWHERE.includes(names.en) ? '' : text;
            for (const [line, expected] of [
              [text, [[names.ru, note]]],
              ...[';', ','].map((sign) => [
                `${first} ${own}${sign} ${text}`,
                [
                  ['Молоко', own],
                  [names.ru, note],
                ],
              ]),
            ] as Array<[string, string[][]]>) {
              signal.throwIfAborted();
              await db.item.deleteMany({ where: { listId } });
              signal.throwIfAborted();
              const { issues } = await send(line, undefined, language);
              const found = (await rows()).map((row) => [row.name, row.note ?? '']);
              if (issues.length > 0 || JSON.stringify(found) !== JSON.stringify(expected)) {
                problems.push(`${shape}: "${line}" -> ${JSON.stringify(found)}`);
              }
            }
          }
        }
        expect({ count: problems.length, first: problems.slice(0, 20) }).toEqual({
          count: 0,
          first: [],
        });
        expect(provider.calls).toBe(0);
      }
    );
  });

  describe('several products the AI finds in a line of several parts', () => {
    const named = (en: string, ru: string): Names => ({ ru, en, es: en });
    const kumquats = named('Kumquats', 'Кумкваты');
    const pomelos = named('Pomelos', 'Помело');
    const line = 'Kumquats 2 lb; Pomelos 3 lb';

    it('KB#3271 B1: the answer in another order, only the first proposal confirmed', async () => {
      provider.reply = [entry(pomelos), entry(kumquats)];
      const issues = await askAi(line, 'en');
      expect(issues.map(({ draft, note }) => [draft?.nameEn, note])).toEqual([
        ['Pomelos', line],
        ['Kumquats', line],
      ]);
      await send(issues[0].text, reject(issues[0]), 'en');
      expect((await rows()).map(({ name, note }) => [name, note])).toEqual([['Помело', line]]);
    });

    it('a card taken for one of the proposals', async () => {
      const pick = pickOf(await addProduct({ product: named('Pink fruit', 'Розовый фрукт') }));
      provider.reply = [entry(pomelos), entry(kumquats)];
      const [issue] = await askAi(line, 'en');
      await send(issue.text, { ...echo(issue), ...pick }, 'en');
      expect(await notes()).toEqual([line]);
    });

    it('three products: every order of the answer, any one confirmed, and all of them', async () => {
      const text = `${line}, Loquats 5 lb`;
      const products = [kumquats, pomelos, named('Loquats', 'Мушмула')];
      const all = await takeSeveral(text, products, 'en');
      expect(all.map((one) => one.rows.length)).toEqual(Array(6).fill([1, 1, 1, 3]).flat());
      expect(all.flatMap((one) => losses(text, one))).toEqual([]);
    });
  });

  it.each<[Language, string, string[]]>([
    ['ru', 'Молоко 2 л; Гречка 500 г, соль морская', ['2 л', '500 г', '']],
    ['en', 'Buckwheat 2 lb, milk 500 ml; sea salt', ['2 lb', '500 ml', '']],
    ['es', 'Sal marina 1/2; leche 2 |, trigo sarraceno', ['1/2', '2 |', '']],
  ])('a line the rules divide: each item keeps its own part (%s)', async (language, text, own) => {
    for (const names of [...WORDS.ru.products, OTHER]) await addProduct({ product: names });
    await send(text, undefined, language);
    expect((await notes()).map((note) => note ?? '')).toEqual(own);
  });

  it('several products the AI finds in one line keep the line, not the words of the AI', async () => {
    const text = 'молоко хлеб 5OO г домашний';
    provider.reply = [
      entry({ ru: 'Молоко', en: 'Milk', es: 'Leche' }),
      entry({ ru: 'Хлеб', en: 'Bread', es: 'Pan' }, '500 г'),
    ];
    const issues = await askAi(text, 'ru');
    expect(issues.map((issue) => issue.text)).toEqual([text, text]);
    for (const issue of issues) await send(issue.text, reject(issue));
    expect((await rows()).map(({ name, note }) => [name, note])).toEqual([
      ['Молоко', text],
      ['Хлеб', `${text}, 500 г`],
    ]);
  });

  it('an addition over the limit is refused with a message, and nothing of the request is written', async () => {
    const pick = pickOf(await addProduct(only('Молоко')));
    const addition = 'холодное '.repeat(60).trim();
    for (const [language, words] of [
      ['ru', 'длиннее 500 символов'],
      ['en', 'longer than 500 characters'],
      ['es', 'supera los 500 caracteres'],
    ] as const) {
      const { status, error } = await send('Молоко 2 л', { ...pick, note: addition }, language);
      expect([status, error]).toEqual([400, expect.stringContaining(words)]);
    }
    expect(await rows()).toEqual([]);
    expect(await db.importRequest.count({ where: { userId: provider.userId } })).toBe(0);
    // It is never cut on the way to the person either.
    provider.reply = [entry({ ru: 'Чай', en: 'Tea', es: 'Té' }, addition)];
    const [issue] = await askAi('Чай 2 л', 'ru');
    expect(issue.note).toBe(`2 л, ${addition}`);
  });

  it('a line with a long note of its own is written whole after a rejection too', async () => {
    const text = `Чай (${'ж'.repeat(700)}) 2 л`;
    provider.reply = [entry({ ru: 'Чай', en: 'Tea', es: 'Té' })];
    const [issue] = await askAi(text, 'ru');
    expect((await send(text, { ...reject(issue), note: issue.note })).status).toBe(200);
    expect(await notes()).toEqual([`${'ж'.repeat(700)}, 2 л`]);
  });
});
