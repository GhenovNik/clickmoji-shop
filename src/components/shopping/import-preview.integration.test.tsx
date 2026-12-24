import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import type { ImportReport } from '@/lib/import-request';
import { readPictureText } from '@/lib/picture-text';
import { CONTROL, EARLIER, ONE_LANGUAGE } from '@/test/import-note-examples';
import { renderWithIntl } from '@/test/intl';

// AGE-2096, AC-2, AC-3 and AC-6: the import window, the real routes of the import and the search,
// and a real PostgreSQL. Only the AI provider, the session and the recognizer are faked. Opt-in:
// set INTEGRATION_DATABASE_URL to a disposable, migrated database. The products belong to the user
// of each test, so other suites on the same database neither see nor change them.

const url = process.env.INTEGRATION_DATABASE_URL;

const provider = vi.hoisted(() => ({ prompts: [] as string[], reply: '[]', userId: '' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        provider.prompts.push(contents);
        return { text: provider.reply };
      },
    };
  },
}));
const session = () => ({ user: { id: provider.userId, role: 'USER' } });
vi.mock('@/lib/auth-guards', () => ({ requireUser: async () => ({ session: session() }) }));
vi.mock('@/lib/auth', () => ({ auth: async () => session() }));
vi.mock('@/lib/picture-text', async (original) => ({
  ...(await original<typeof import('@/lib/picture-text')>()),
  readPictureText: vi.fn(),
}));
// The cleanup acts on the whole database and would take the rows its own test is counting.
vi.mock('@/lib/services/import-request-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/import-request-store')>()),
  deleteExpiredImportSteps: async () => undefined,
}));
vi.mock('@/lib/prisma', async () => {
  const { createHookedPrisma } = await import('@/test/hooked-prisma');
  return createHookedPrisma(process.env.INTEGRATION_DATABASE_URL);
});

type Answer = { results: ImportReport };

describe.skipIf(!url)('the preview of an import on PostgreSQL', () => {
  const tag = Array.from({ length: 6 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26))
  ).join('');
  let db: PrismaClient;
  let Modal: typeof import('./ImportListModal').default;
  let categoryId: string;
  let listId: string;
  let posts: number;
  let locale: Locale;
  /** Changes an answer of the import route on its way to the window. */
  let onTheWay: ((answer: Answer) => Answer) | undefined;
  let loseAnswer: boolean;
  /** The words the catalogue is asked for instead of those of the row. */
  let searchFor: string | undefined;

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    ({ prisma: db } = await import('@/lib/prisma'));
    ({ default: Modal } = await import('./ImportListModal'));
    const { POST } = await import('@/app/api/lists/import-text/route');
    const { GET } = await import('@/app/api/search/route');
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      const headers = { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` };
      const address = `http://localhost${path}`;
      if (path.startsWith('/api/search?')) {
        const search = new URL(address);
        if (searchFor) search.searchParams.set('q', searchFor);
        return GET(new Request(search, { headers }));
      }
      if (path !== '/api/lists/import-text') throw new Error(`unexpected request ${path}`);
      posts += 1;
      const answer = await POST(
        new Request(address, { method: 'POST', headers, body: String(init?.body) })
      );
      if (loseAnswer) {
        loseAnswer = false;
        throw new TypeError('Failed to fetch');
      }
      return onTheWay ? Response.json(onTheWay(await answer.json())) : answer;
    });
    const order = 3_000_000 + Math.floor(Math.random() * 1_000_000);
    const category = { name: `Полка ${tag}`, nameEn: `Shelf ${tag}`, emoji: '🧺', order };
    categoryId = (await db.category.create({ data: category })).id;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (!db) return;
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.user.deleteMany({ where: { email: { endsWith: `-${tag}@example.test` } } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    provider.prompts = [];
    provider.reply = '[]';
    posts = 0;
    locale = 'ru';
    searchFor = undefined;
    onTheWay = undefined;
    loseAnswer = false;
    const email = `preview-${Math.random().toString(36).slice(2)}-${tag}@example.test`;
    provider.userId = (await db.user.create({ data: { email } })).id;
    listId = (await db.list.create({ data: { userId: provider.userId, name: 'Покупки' } })).id;
  });

  const product = async (
    [name, nameEn, nameEs]: string[],
    variant?: [name: string, nameEn: string, nameEs: string]
  ) =>
    db.product.create({
      data: {
        name,
        nameEn,
        nameEs,
        emoji: '',
        categoryId,
        isGlobal: false,
        createdById: provider.userId,
        ...(variant && {
          variants: {
            create: { name: variant[0], nameEn: variant[1], nameEs: variant[2], emoji: '' },
          },
        }),
      },
    });
  const pork = ['Свинина', 'Pork', 'Cerdo'];
  const beef = ['Говядина', 'Beef', 'Carne de res'];
  const chicken = ['Курица', 'Chicken', 'Pollo'];
  const milk = ['Молоко', 'Milk', 'Leche'];
  const eggs = ['Яйца', 'Eggs', 'Huevos'];

  const items = async () =>
    (
      await db.item.findMany({
        where: { listId },
        include: { product: true, variant: true },
        // Rows of one step may share a millisecond.
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
    ).map(({ product, variant, note }) => [product.name, variant?.name ?? null, note]);
  const counts = async () => ({
    items: await db.item.count({ where: { listId } }),
    products: await db.product.count({ where: { createdById: provider.userId } }),
    steps: await db.importRequest.count({ where: { userId: provider.userId } }),
  });

  const copy = () => messages[locale].lists.importModal;
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
  const onClose = vi.fn();
  function open(text: string) {
    onClose.mockReset();
    renderWithIntl(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
      >
        <Modal listId={listId} isOpen onClose={onClose} />
      </QueryClientProvider>,
      { locale }
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  }
  const review = () => press(copy().review);
  const firstRow = () => within(screen.getAllByRole('listitem')[0]);
  const editFirst = () =>
    fireEvent.click(firstRow().getByRole('button', { name: new RegExp(`^${copy().editRow}: `) }));

  describe('AC-2: a cut of meat', () => {
    const lines: Array<[Locale, string, string]> = [
      ['ru', 'свиная шея 600 г', 'шея, 600 г'],
      ['en', 'pork neck 600 g', 'neck, 600 g'],
      ['es', 'cuello de cerdo 600 g', 'cuello, 600 g'],
    ];
    it.each(lines)('%s "%s" is pork with the cut in the note', async (language, text, note) => {
      locale = language;
      await product(pork);
      open(text);
      review();
      expect(firstRow().getByText(new RegExp(note))).toBeVisible();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([['Свинина', null, note]]);
      expect(provider.prompts).toEqual([]);
    });

    it.each(lines)('%s "%s" is the variant when there is one', async (language, text, note) => {
      locale = language;
      await product(pork, ['Шея', 'Neck', 'Cuello']);
      open(text);
      review();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([['Свинина', 'Шея', note.split(', ')[1]]]);
    });

    it.each(['cuello de res 600 g', 'cuello de carne de res 600 g', 'cuello de ternera 600 g'])(
      '"%s" is the beef of the catalogue',
      async (text) => {
        locale = 'es';
        await product(beef);
        await product(pork);
        open(text);
        review();
        expect(firstRow().getByText(/Carne de res/)).toHaveTextContent('cuello, 600 g');
        press(copy().import);
        await screen.findByText(copy().doneTitle);
        expect(await items()).toEqual([['Говядина', null, 'cuello, 600 g']]);
        expect(provider.prompts).toEqual([]);
      }
    );

    it('a new product from the AI gets the cut in its note once', async () => {
      const draft = { nameRu: 'Свинина', nameEn: 'Pork', categoryName: `Shelf ${tag}` };
      provider.reply = JSON.stringify([{ line: 1, ...draft, note: 'охлаждённая' }]);
      open('600 г свиная шея');
      review();
      press(copy().import);
      const create = await screen.findByRole('button', { name: copy().createOne });
      const note = '600 г, шея, охлаждённая';
      expect(screen.getByText(new RegExp(`- ${note}$`))).toBeVisible();
      fireEvent.click(create);
      await screen.findByText(new RegExp(copy().createdTitle));
      expect(await items()).toEqual([['Свинина', null, note]]);
    });

    it('a new product offered beside a similar card shows the note it will be written with', async () => {
      await product(['Свинина копчёная', 'Smoked pork', 'Cerdo ahumado']);
      const draft = { nameRu: 'Свинина', nameEn: 'Pork', categoryName: `Shelf ${tag}` };
      provider.reply = JSON.stringify([{ line: 1, ...draft }]);
      open('свиная шея 6OO г');
      review();
      press(copy().import);
      const other = messages.ru.catalog.shared.notThisProduct;
      const button = await screen.findByRole('button', { name: other });
      expect(screen.getByText(/ - шея, 6OO г$/)).toBeVisible();
      fireEvent.click(button);
      await screen.findByText(new RegExp(copy().createdTitle));
      expect(await items()).toEqual([['Свинина', null, 'шея, 6OO г']]);
    });

    it('a card with the words as typed goes before both', async () => {
      await product(pork, ['Шея', 'Neck', 'Cuello']);
      await product(['Свиная шея', 'Pork neck roast', 'Cuello asado']);
      open('свиная шея 600 г');
      review();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([['Свиная шея', null, '600 г']]);
    });

    it.each(['куриная печень 500 г', 'свиной фарш 500 г'])(
      '"%s" becomes neither chicken nor pork',
      async (text) => {
        await product(pork);
        await product(chicken);
        open(text);
        review();
        press(copy().import);
        await screen.findByText(copy().choiceTitle);
        expect(await items()).toEqual([]);
      }
    );
  });

  const takeCard = async (name = 'Молоко') => {
    editFirst();
    // Its category is in the name too: other suites may have products named alike.
    const card = new RegExp(`^${name}\\s*(?:Полка|Shelf)`);
    fireEvent.click(await screen.findByRole('button', { name: card }));
    await screen.findByText(copy().fromCatalog);
  };

  describe('FR-1: a line of several names is shown as it will be written', () => {
    const shown = () =>
      screen
        .getAllByRole('listitem')
        .flatMap((row) => [...row.querySelectorAll('p')])
        .filter((p) => p.querySelector('.font-semibold'))
        .map((p) => p.textContent);
    const written = async () =>
      (await items()).map(([name, variant, note]) =>
        [variant ? `${name} (${variant})` : name, note].filter(Boolean).join(' — ')
      );
    const whole = ['Соль, морская', 'Sea salt', 'Sal marina'];
    const parts = [
      ['Соль', 'Salt', 'Sal'],
      ['Морская', 'Sea', 'Marina'],
    ];
    const neck: [string, string, string] = ['Шея', 'Neck', 'Cuello'];
    it.each<[string, string, () => Promise<unknown>, string[]]>([
      ['with a card', 'соль, морская', () => product(whole), ['Соль, морская']],
      [
        'with a card and a note',
        'соль, морская 1 кг',
        () => product(whole),
        ['Соль, морская — 1 кг'],
      ],
      [
        'with cards for all of it and for its parts',
        'соль, морская 1 кг',
        async () => {
          for (const names of [whole, ...parts]) await product(names);
        },
        ['Соль, морская — 1 кг'],
      ],
      [
        'with cards for its parts only',
        'соль, морская 1 кг',
        async () => {
          for (const names of parts) await product(names);
        },
        ['Соль', 'Морская — 1 кг'],
      ],
      // The route looks for the cut and for its animal before it divides a line.
      [
        'a cut',
        'свиная шея, без кости 600 г',
        () => product(pork),
        ['Свинина — шея без кости, 600 г'],
      ],
      [
        'a cut that is a variant',
        'свиная шея, без кости 600 г',
        () => product(pork, neck),
        ['Свинина (Шея) — без кости, 600 г'],
      ],
    ])('%s: "%s"', async (_name, text, prepare, expected) => {
      await prepare();
      open(text);
      review();
      await waitFor(() => expect(shown()).toEqual(expected));
      await waitFor(() => expect(screen.queryByText(copy().divisionChecking)).toBeNull());
      expect(posts).toBe(0);
      expect(await counts()).toMatchObject({ items: 0, steps: 0 });
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await written()).toEqual(expected);
      expect(provider.prompts).toEqual([]);
    });
  });

  describe('AC-12: a number that belongs to the name', () => {
    const digits: Record<Locale, [milk: string, unit: string]> = {
      ru: ['Молоко 2 л', '500 мл'],
      en: ['Milk 2 l', '500 ml'],
      es: ['Leche 2 l', '500 ml'],
    };
    const cases = (['ru', 'en', 'es'] as const).flatMap((language) =>
      ['7 Up', '7 Up Zero', 'Diet 7 Up', '7 Days', 'Formula 1'].flatMap((name) =>
        [';', ','].map((sign) => [language, name, sign] as const)
      )
    );
    const splitFirst = () =>
      fireEvent.click(
        firstRow().getByRole('button', { name: new RegExp(`^${copy().splitParts}: `) })
      );

    it.each(cases)('%s: milk and "%s" with "%s" are two items', async (language, name, sign) => {
      locale = language;
      const [first, amount] = digits[language];
      const expected = [
        ['Молоко', null, first.replace(/^\S+ /, '')],
        [name, null, `${name} ${amount}`],
      ];
      const text = `${first}${sign} ${name} ${amount}`;
      await product(milk);
      await product([name, name, name]);
      // Divided by the import.
      open(text);
      review();
      await waitFor(() => expect(screen.queryByText(copy().divisionChecking)).toBeNull());
      expect(
        firstRow().getByRole('button', { name: new RegExp(copy().splitSingle) })
      ).toBeVisible();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual(expected);
      cleanup();
      // Divided by the person in the preview.
      open(text);
      review();
      splitFirst();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([...expected, ...expected]);
      expect(provider.prompts).toEqual([]);
    });

    const orders = (['ru', 'en', 'es'] as const).flatMap((language) =>
      [
        ['1,5 l', '5,1 l'],
        ['1/2', '2/1'],
        ['2–3', '3–2'],
        ['2 l 3 l', '3 l 2 l'],
        ['3.2', '2.3'],
      ].map((pair) => {
        const [typed, own] = pair.map((one) =>
          language === 'ru' ? one.replaceAll('l', 'л') : one
        );
        return [language, typed, own] as const;
      })
    );
    it.each(orders)('%s: "%s" on a card with "%s" stays in the note', async (...given) => {
      const [language, typed, own] = given;
      locale = language;
      const name = digits[language][0].split(' ')[0];
      const note = `${name} ${typed}`;
      const names = milk.map((one) => `${one} ${own}`);
      await product(names);
      const row = () => screen.getAllByRole('listitem')[0].querySelector('p')?.textContent;
      // The import finds the card by itself; before that the row knows only the line.
      open(`${name} ${typed}`);
      review();
      const read = typed.replace(/^(2 \S+) 3/, '$1, 3');
      await waitFor(() => expect(row()).toBe(`${name} — ${read}`));
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([[names[0], null, note]]);
      cleanup();
      // The person takes it, and the preview shows it as it will be written.
      open(`${name} ${typed}`);
      review();
      const card = `${name} ${own}`;
      await takeCard(card);
      expect(row()).toBe(`${card} — ${note}`);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([
        [names[0], null, note],
        [names[0], null, note],
      ]);
      cleanup();
      // The person divides the line first.
      open(`${name} ${typed}; 7 Up`);
      await product(['7 Up', '7 Up', '7 Up']);
      review();
      splitFirst();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect((await items()).slice(2)).toEqual([
        [names[0], null, note],
        ['7 Up', null, null],
      ]);
      expect(provider.prompts).toEqual([]);
    });

    it.each([...ONE_LANGUAGE, ...EARLIER, ...CONTROL])(
      'the examples of the reviews: "$text" beside $names',
      async ({ language, text, names, note }) => {
        locale = language;
        const card = names[language];
        await product([names.ru, names.en, names.es]);
        const row = () => screen.getAllByRole('listitem')[0].querySelector('p')?.textContent;
        const stored = [names.ru, null, note];
        // The import finds the card by itself.
        open(text);
        review();
        press(copy().import);
        await screen.findByText(copy().doneTitle);
        expect(await items()).toEqual([stored]);
        cleanup();
        // The person takes the card, and the first answer is lost on its way.
        searchFor = card;
        loseAnswer = true;
        open(text);
        review();
        await takeCard(card);
        expect(row()).toBe(note ? `${card} — ${note}` : card);
        press(copy().import);
        await screen.findByText(copy().outcomeUnknown);
        press(new RegExp(copy().parseAgain));
        await screen.findByText(copy().doneTitle);
        expect(await items()).toEqual([stored, stored]);
        expect(provider.prompts).toEqual([]);
      }
    );

    it.each(['7 Up', 'Omega 3'])('"%s" gets no note of its own number', async (name) => {
      await product([name, name, name]);
      open(name);
      review();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([[name, null, null]]);
    });

    it('the question of the server is answered with "different items"', async () => {
      await product(['7 Up Zero', '7 Up Zero', '7 Up Zero']);
      await product(['Молоко топлёное', 'Baked milk', 'Leche horneada']);
      open('Молоко топлён 2 л; 7 Up Zero 500 мл');
      review();
      press(copy().import);
      fireEvent.click(await screen.findByRole('button', { name: copy().splitParts }));
      await waitFor(async () =>
        expect(await items()).toEqual([['7 Up Zero', null, '7 Up Zero 500 мл']])
      );
      expect(provider.prompts).toEqual([]);
    });

    it('is offered for the row being edited, and "Diet 7 Up 2 l" needs no AI', async () => {
      await product(['Diet 7 Up', 'Diet 7 Up', 'Diet 7 Up']);
      open('Diet 7 Up 2 l');
      review();
      await takeCard('Diet 7 Up');
      expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Diet 7 Up — Diet 7 Up 2 l');
      cleanup();
      open('Diet 7 Up 2 l');
      review();
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([['Diet 7 Up', null, 'Diet 7 Up 2 l']]);
      expect(provider.prompts).toEqual([]);
    });
  });

  // The answer of the version before `addition`, from its server or stored by it for a repeat.
  describe('an import that began on the former version', () => {
    const former = ({ results }: Answer): Answer => ({
      results: {
        ...results,
        unresolved: results.unresolved.map((issue) => ({ ...issue, addition: undefined })),
      },
    });
    const begin = async () => {
      await product(['Молоко топлёное', 'Baked milk', 'Leche horneada']);
      const entry = (line: number, nameRu: string, nameEn: string) => ({
        ...{ line, nameRu, nameEn, categoryName: `Shelf ${tag}`, note: 'без лактозы' },
      });
      provider.reply = JSON.stringify([
        entry(1, 'Молоко топлёное', 'Baked milk'),
        entry(2, 'Тархун', 'Tarragon'),
      ]);
      open('Варенец 2 л\nТархун 3 л');
      review();
      press(copy().import);
    };
    const finish = async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Молоко топлёное\s*Полка/ }));
      await waitFor(async () => expect(await items()).toHaveLength(1));
      fireEvent.click(await screen.findByRole('button', { name: copy().createOne }));
      await screen.findByText(new RegExp(copy().createdTitle));
      expect(await items()).toEqual([
        ['Молоко топлёное', null, 'Варенец 2 л, без лактозы'],
        ['Тархун', null, '3 л, без лактозы'],
      ]);
      expect(provider.prompts).toHaveLength(1);
    };

    it('its answer keeps the quantity and the addition, each once', async () => {
      onTheWay = former;
      await begin();
      await finish();
    });

    it('so does its stored answer, repeated under the same id', async () => {
      loseAnswer = true;
      await begin();
      await screen.findByText(copy().outcomeUnknown);
      const [step] = await db.importRequest.findMany({ where: { userId: provider.userId } });
      const response = former(step.response as unknown as Answer);
      await db.importRequest.update({
        where: { userId_requestId: { userId: provider.userId, requestId: step.requestId } },
        data: { response: JSON.parse(JSON.stringify(response)) },
      });
      press(new RegExp(copy().parseAgain));
      await finish();
      expect((await counts()).steps).toBe(3);
    });
  });

  describe('FR-4: nothing of a line is lost with a taken card', () => {
    it.each([
      ['Соль (1/2, по вкусу)', 'Соль', '1/2, по вкусу', '1/2, по вкусу', false],
      // The second number is still among the words, so the card would take it away.
      ['Молоко (5OO мл) 2OO мл', 'Молоко 2OO мл', '5OO мл', '5OO мл, 2OO мл', true],
    ])('"%s"', async (text, name, note, written, unclear) => {
      const [card] = name.split(' ');
      await product(card === 'Соль' ? ['Соль', 'Salt', 'Sal'] : milk);
      open(text);
      review();
      const row = () => screen.getAllByRole('listitem')[0];
      const marked = copy().checkRow.replace('{text}', text);
      expect(row().querySelector('p')?.textContent).toBe(`${name} — ${note}`);
      expect(row().textContent?.includes(marked)).toBe(unclear);
      await takeCard(card);
      expect(row().querySelector('p')?.textContent).toBe(`${card} — ${written}`);
      expect(row().textContent?.includes(marked)).toBe(unclear);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([[card, null, written]]);
      expect(provider.prompts).toEqual([]);
    });

    const long = `Молоко (${'ж'.repeat(1050)}) 2 л`;
    it.each([
      ['the same number twice', 'Молоко 5OO мл 5OO мл', 'Молоко 5OO мл', 'Молоко 5OO мл 5OO мл'],
      ['a line too long to be read', long, 'Молоко', long],
      ['a word the card does not say', 'Молоко фермерское 1 л', 'Молоко', 'Молоко фермерское 1 л'],
      ['a bar behind the number', 'Молоко 2 |', 'Молоко', '2 |'],
    ])('FR-9: %s is in the row as the preview shows it', async (_name, text, card, note) => {
      await product([card, 'Milk', 'Leche']);
      searchFor = card;
      open(text);
      review();
      await takeCard(card);
      const row = screen.getAllByRole('listitem')[0];
      expect(row.querySelector('p')?.textContent).toBe(`${card} — ${note}`);
      expect(posts).toBe(0);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([[card, null, note]]);
    });

    it('FR-9: an addition of the AI over the limit gives a message, writes nothing and stays', async () => {
      const draft = { nameRu: 'Тархун', nameEn: 'Tarragon', categoryName: `Shelf ${tag}` };
      provider.reply = JSON.stringify([{ line: 1, ...draft, note: 'холодный '.repeat(60).trim() }]);
      open('Тархун 2 л');
      review();
      press(copy().import);
      const create = await screen.findByRole('button', { name: copy().createOne });
      const before = await counts();
      const sent = posts;
      fireEvent.click(create);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        copy().noteTooLong.replace('{max}', '500')
      );
      expect(screen.getByText(/^Новый товар: Тархун .* - 2 л, холодный/)).toBeVisible();
      expect(posts).toBe(sent);
      expect(await counts()).toEqual(before);
      expect(await items()).toEqual([]);
    });

    it('a cut with a misread number finds no card by itself and keeps both beside a taken one', async () => {
      await product(pork);
      const text = 'свиная шея 6OO г';
      open(text);
      review();
      press(copy().import);
      await screen.findByText(copy().choiceTitle);
      expect(await items()).toEqual([]);
      cleanup();
      open(text);
      review();
      expect(firstRow().queryByText(/заметка/)).toBeNull();
      // The search does not know that these words are pork, so it is asked for pork here.
      searchFor = 'Свинина';
      await takeCard('Свинина');
      expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Свинина — шея, 6OO г');
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([['Свинина', null, 'шея, 6OO г']]);
    });

    it('a divided line keeps the cut and the number of the part a card was taken for', async () => {
      await product(pork);
      await product(milk);
      searchFor = 'Свинина';
      open('молоко 2 л, свиная шея 6OO г');
      review();
      fireEvent.click(
        firstRow().getByRole('button', { name: new RegExp(`^${copy().splitParts}: `) })
      );
      const row = () => within(screen.getAllByRole('listitem')[1]);
      fireEvent.click(row().getByRole('button', { name: new RegExp(`^${copy().editRow}: `) }));
      fireEvent.click(await row().findByRole('button', { name: /^Свинина\s*Полка/ }));
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([
        ['Молоко', null, '2 л'],
        ['Свинина', null, 'шея, 6OO г'],
      ]);
    });
  });

  // Stage 3. The note on the screen is compared with a note written by hand, and so is the stored one.
  describe('a line nobody can take apart for sure', () => {
    const text = 'Milk 2 l; 500 g, Sugar';
    const sugar = ['Сахар', 'Sugar', 'Azúcar'];
    const rows = () => screen.getAllByRole('listitem');
    const products = () =>
      rows()
        .flatMap((row) => [...row.querySelectorAll('p')])
        .filter((p) => p.querySelector('.font-semibold'))
        .map((p) => p.textContent);
    const pressOn = (row: HTMLElement, name: string) =>
      fireEvent.click(within(row).getByRole('button', { name: new RegExp(`^${name}: `) }));
    const typeIn = (row: HTMLElement, value: string) =>
      fireEvent.change(within(row).getByLabelText(copy().editLabel), { target: { value } });
    const stored = async () => (await items()).map(([name, , note]) => [name, note]).sort();
    beforeEach(async () => {
      locale = 'en';
      await product(milk);
    });

    it('AC-3: the import divides it as the marked row says', async () => {
      await product(sugar);
      open(text);
      review();
      expect(products()).toEqual([`Milk — ${text}`, `Sugar — ${text}`]);
      expect(rows()[0]).toHaveTextContent(copy().sharedLine);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', text],
        ['Сахар', text],
      ]);
    });

    it('AC-3: divided in the preview, and the step is repeated after a lost answer', async () => {
      await product(sugar);
      loseAnswer = true;
      open(text);
      review();
      pressOn(rows()[0], copy().splitParts);
      expect(products()).toEqual([`Milk — ${text}`, `Sugar — ${text}`]);
      expect(rows()).toHaveLength(2);
      for (const row of rows()) expect(row).toHaveTextContent(copy().sharedLine);
      press(copy().import);
      await screen.findByText(copy().outcomeUnknown);
      press(new RegExp(copy().parseAgain));
      await screen.findByText(copy().doneTitle);
      expect(posts).toBe(2);
      expect(await stored()).toEqual([
        ['Молоко', text],
        ['Сахар', text],
      ]);
    });

    it('AC-3: only one of its products is left in', async () => {
      await product(sugar);
      open(text);
      review();
      pressOn(rows()[0], copy().splitParts);
      pressOn(rows()[0], copy().leaveOut);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([['Сахар', text]]);
    });

    it('AC-3: divided by a card taken for a part of it', async () => {
      await product(sugar);
      open(text);
      review();
      editFirst();
      const field = within(rows()[0]).getByLabelText<HTMLInputElement>(copy().editLabel);
      field.setSelectionRange(text.length, text.length);
      fireEvent.select(field);
      // Cards like the whole line are offered until those of the part are found.
      const hint = (name: string) =>
        within(rows()[0]).queryByRole('button', { name: new RegExp(`^${name}\\s*Shelf`) });
      await waitFor(() => expect([hint('Sugar'), hint('Milk')]).toEqual([expect.anything(), null]));
      fireEvent.click(hint('Sugar')!);
      expect(products()).toEqual([`Milk — ${text}`, `Sugar — ${text}`]);
      for (const row of rows()) expect(row).toHaveTextContent(copy().sharedLine);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', text],
        ['Сахар', text],
      ]);
    });

    it('AC-3: a row edited afterwards has the note of its new text', async () => {
      await product(sugar);
      open(text);
      review();
      pressOn(rows()[0], copy().splitParts);
      pressOn(rows()[1], copy().editRow);
      typeIn(rows()[1], 'Sugar 500 g');
      expect(products()).toEqual([`Milk — ${text}`, 'Sugar — 500 g']);
      expect(rows()[1]).not.toHaveTextContent(copy().sharedLine);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', text],
        ['Сахар', '500 g'],
      ]);
    });

    it('AC-3: divided by the answer to the question of the server', async () => {
      await product(['Сахар тростниковый', 'Cane sugar', 'Azúcar de caña']);
      open(text);
      review();
      expect(products()).toEqual([`Milk — ${text}`, `Sugar — ${text}`]);
      press(copy().import);
      const divide = await screen.findByRole('button', { name: copy().splitParts });
      expect(screen.getByText(copy().sharedLine)).toBeVisible();
      expect(await stored()).toEqual([]);
      fireEvent.click(divide);
      fireEvent.click(await screen.findByRole('button', { name: /^Cane sugar\s*Shelf/ }));
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', text],
        ['Сахар тростниковый', text],
      ]);
      expect(provider.prompts).toEqual([]);
    });

    it('AC-2: divided by the AI, with one product confirmed and the other left', async () => {
      const entry = (nameRu: string, nameEn: string) => ({
        ...{ line: 1, nameRu, nameEn, categoryName: `Shelf ${tag}` },
      });
      provider.reply = JSON.stringify([
        entry('Кумкваты', 'Kumquats Pomelos'),
        entry('Помело', 'Pomelos'),
      ]);
      const line = 'Kumquats 2 lb; Pomelos 3 lb';
      open(line);
      review();
      press(copy().import);
      const [create] = await screen.findAllByRole('button', { name: copy().createOne });
      expect(screen.getAllByText(copy().sharedLine)).toHaveLength(2);
      expect(screen.getAllByText(new RegExp(`- ${line}$`))).toHaveLength(2);
      fireEvent.click(create);
      await waitFor(async () => expect(await stored()).toEqual([['Кумкваты', line]]));
    });

    it('stage 4, AC-5: divided by the AI, with the first product confirmed and then the second', async () => {
      const entry = (nameRu: string, nameEn: string) => ({
        ...{ line: 1, nameRu, nameEn, categoryName: `Shelf ${tag}` },
      });
      provider.reply = JSON.stringify([
        entry('Кумкваты', 'Kumquats Pomelos'),
        entry('Помело', 'Pomelos'),
      ]);
      const line = 'Kumquats 2 lb; Pomelos 3 lb';
      open(line);
      review();
      press(copy().import);
      const [create] = await screen.findAllByRole('button', { name: copy().createOne });
      fireEvent.click(create);
      await waitFor(async () => expect(await stored()).toEqual([['Кумкваты', line]]));
      const second = () =>
        screen.getByRole<HTMLButtonElement>('button', { name: copy().createOne });
      await waitFor(() => expect(second()).toBeEnabled());
      fireEvent.click(second());
      // The new card has the word of the second product, so the person is asked about it once.
      const other = messages.en.catalog.shared.notThisProduct;
      fireEvent.click(await screen.findByRole('button', { name: other }));
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Кумкваты', line],
        ['Помело', line],
      ]);
      // The third product is the milk of every test here.
      expect(await counts()).toMatchObject({ items: 2, products: 3 });
      expect(provider.prompts).toHaveLength(1);
    });

    it('stage 4, AC-1: a multiplication sign waits for the person, and nothing is asked about it', async () => {
      await product(['Хлеб', 'Bread', 'Pan']);
      open('Milk\n4 x\nBread 1 pc\nx');
      review();
      expect(rows()).toHaveLength(4);
      for (const at of [1, 3]) expect(rows()[at]).toHaveTextContent(copy().noProduct);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', null],
        ['Хлеб', '1 pc'],
      ]);
      expect(provider.prompts).toEqual([]);
    });

    it('FR-3: a number inside a line stays with its product when the person divides it', async () => {
      await product(sugar);
      open('Milk 2 l; 2. 5 kg Sugar');
      review();
      pressOn(rows()[0], copy().splitParts);
      expect(products()).toEqual(['Milk — 2 l', 'Sugar — 2. 5 kg']);
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', '2 l'],
        ['Сахар', '2. 5 kg'],
      ]);
    });

    it('AC-4: a line without a product waits for the person and is moved to its product', async () => {
      await product(['Хлеб', 'Bread', 'Pan']);
      open('Milk\n2 |\nBread 1 pc\n180°\n---');
      review();
      expect(rows()).toHaveLength(4);
      expect(rows()[1]).toHaveTextContent(`2 | (${copy().leftOut})`);
      expect(rows()[1]).toHaveTextContent(copy().noProduct);
      editFirst();
      typeIn(rows()[0], 'Milk 2 |');
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await stored()).toEqual([
        ['Молоко', '2 |'],
        ['Хлеб', '1 pc'],
      ]);
    });
  });

  describe('AC-3: a cancel', () => {
    const text = 'Молоко 2 л\nЯйца 10';
    const stages: Array<[string, () => void | Promise<void>]> = [
      ['in the text', () => {}],
      [
        'after the reading of a picture',
        async () => {
          vi.mocked(readPictureText).mockResolvedValue('Яйца 10');
          fireEvent.change(document.querySelector('input[type="file"]')!, {
            target: { files: [new File(['x'], 'list.png', { type: 'image/png' })] },
          });
          await screen.findByText(copy().pictureDone);
        },
      ],
      ['in the preview', () => review()],
      [
        'after edits',
        () => {
          review();
          editFirst();
          fireEvent.change(screen.getByLabelText(copy().editLabel), {
            target: { value: 'Яйца 20' },
          });
          fireEvent.click(screen.getByRole('switch'));
        },
      ],
      [
        'after a card was taken',
        async () => {
          review();
          await takeCard();
        },
      ],
    ];
    it.each(stages)('%s leaves everything as it was', async (_name, go) => {
      await product(milk);
      await product(eggs);
      const before = await counts();
      open(text);
      await go();
      // Anything sent by mistake gets the time to be written.
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
      press(copy().cancel);
      expect(onClose).toHaveBeenCalledOnce();
      cleanup();
      expect(await counts()).toEqual(before);
      expect(before).toEqual({ items: 0, products: 2, steps: 0 });
      expect(posts).toBe(0);
      expect(provider.prompts).toEqual([]);
    });

    it('a taken card is written with the other rows, after the confirmation', async () => {
      await product(milk);
      await product(eggs);
      open(text);
      review();
      await takeCard();
      expect(await counts()).toEqual({ items: 0, products: 2, steps: 0 });
      press(copy().import);
      await screen.findByText(copy().doneTitle);
      expect(await items()).toEqual([
        ['Молоко', null, '2 л'],
        ['Яйца', null, '10'],
      ]);
      expect((await counts()).steps).toBe(1);
    });

    it('at a later step keeps what was confirmed and adds nothing', async () => {
      await product(milk);
      provider.reply = JSON.stringify([
        { line: 1, nameRu: 'Тархун', nameEn: 'Tarragon', categoryName: `Shelf ${tag}` },
      ]);
      open('Молоко 2 л\nТархун');
      review();
      press(copy().import);
      await screen.findByRole('button', { name: copy().createOne });
      const confirmed = await counts();
      expect(confirmed).toEqual({ items: 1, products: 1, steps: 1 });
      fireEvent.click(screen.getAllByRole('button', { name: messages.ru.common.close })[0]);
      expect(onClose).toHaveBeenCalledOnce();
      cleanup();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await counts()).toEqual(confirmed);
      expect(await items()).toEqual([['Молоко', null, '2 л']]);
    });
  });

  describe('AC-6: a recipe', () => {
    const recipe = (more = '') =>
      `Ингредиенты:\nМолоко 100 мл\nЯйца 3 шт\n${more}\nПриготовление:\n` +
      '1. Взбейте яйца с молоком.\n2. Жарьте 5 минут на среднем огне.\n';

    it.each([
      ['makes no AI call when every ingredient matches', '', 0],
      ['makes one AI call for all unknown lines, without the steps', 'Тархун\nБайкал', 1],
    ])('%s', async (_name, more, calls) => {
      await product(milk);
      await product(eggs);
      open(recipe(more));
      review();
      fireEvent.click(screen.getByRole('switch'));
      press(copy().import);
      await screen.findByText(calls ? copy().partialTitle : copy().doneTitle);
      await waitFor(() => expect(provider.prompts).toHaveLength(calls));
      expect(posts).toBe(1);
      expect(await items()).toEqual([
        ['Молоко', null, '100 мл'],
        ['Яйца', null, '3 шт'],
      ]);
      for (const prompt of provider.prompts) {
        expect(prompt).toContain('Тархун');
        expect(prompt).toContain('Байкал');
        expect(prompt).not.toMatch(/Взбейте|Жарьте|Приготовление/);
      }
    });
  });
});
