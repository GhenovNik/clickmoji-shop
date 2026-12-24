import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { locales, type Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { MAX_IMPORT_TEXT_CHARS, MAX_REVIEW_TEXT_CHARS } from '@/lib/import-lines';
import { cardVariant, productCard } from '@/test/product-cards';
import { renderWithIntl } from '@/test/intl';
import ImportListModal from './ImportListModal';

// The preview of an import (AGE-2096, stage 2): what the person does with the rows and what the
// confirmation sends. The rules that read a line have their own table, import-examples.test.ts.

type Recipe = {
  heading: string;
  milk: string;
  flour: string;
  salt: string;
  step: string;
  milkRow: string;
  flourRow: string;
  saltRow: string;
  edited: string;
  editedRow: string;
};
const recipes: Record<Locale, Recipe> = {
  ru: {
    heading: 'Ингредиенты:',
    milk: '½ стакана молока',
    flour: 'Мука 200 г',
    salt: 'Соль по вкусу',
    step: 'Смешайте муку с молоком и выпекайте 20 минут.',
    milkRow: 'Молока — ½ стакана',
    flourRow: 'Мука — 200 г',
    saltRow: 'Соль — по вкусу',
    edited: 'Мука ржаная 1–2 кг',
    editedRow: 'Мука ржаная — 1–2 кг',
  },
  en: {
    heading: 'Ingredients:',
    milk: '½ cup milk',
    flour: 'Flour 200 g',
    salt: 'Salt to taste',
    step: 'Mix the flour with the milk and bake for 20 minutes.',
    milkRow: 'Milk — ½ cup',
    flourRow: 'Flour — 200 g',
    saltRow: 'Salt — to taste',
    edited: 'Rye flour 1–2 kg',
    editedRow: 'Rye flour — 1–2 kg',
  },
  es: {
    heading: 'Ingredientes:',
    milk: '½ taza de leche',
    flour: 'Harina 200 g',
    salt: 'Sal al gusto',
    step: 'Mezcla la harina con la leche y hornea 20 minutos.',
    milkRow: 'Leche — ½ taza',
    flourRow: 'Harina — 200 g',
    saltRow: 'Sal — al gusto',
    edited: 'Harina de centeno 1–2 kg',
    editedRow: 'Harina de centeno — 1–2 kg',
  },
};

let network: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let found: unknown[];
const sent = () =>
  network.mock.calls
    .filter(([url]) => !url.startsWith('/api/search'))
    .map(([url, init]) => ({ url, ...JSON.parse(String(init?.body)) }));

beforeEach(() => {
  found = [];
  network = vi.fn(async (url: string) =>
    url.startsWith('/api/search')
      ? Response.json(found)
      : Response.json({ results: { added: [], created: [], unresolved: [] } })
  );
  vi.stubGlobal('fetch', network);
});

function open(locale: Locale) {
  const copy = messages[locale].lists.importModal;
  renderWithIntl(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ImportListModal listId="list-1" isOpen onClose={vi.fn()} />
    </QueryClientProvider>,
    { locale }
  );
  const field = () => screen.getByLabelText<HTMLTextAreaElement>(copy.textLabel);
  const rows = () => within(screen.getByRole('list')).getAllByRole('listitem');
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  return {
    copy,
    field,
    rows,
    press,
    rowOf: (text: string) => rows().find((row) => row.textContent?.includes(text))!,
    review: (text: string) => {
      fireEvent.change(field(), { target: { value: text } });
      press(copy.review);
    },
    pressIn: (row: HTMLElement, name: string) =>
      fireEvent.click(within(row).getByRole('button', { name: new RegExp(`^${name}: `) })),
    edit: (row: HTMLElement, value: string) =>
      fireEvent.change(within(row).getByLabelText(copy.editLabel), { target: { value } }),
    onlyIngredients: () => fireEvent.click(screen.getByRole('switch')),
  };
}

describe.each(locales)('the rows of a recipe in %s', (locale) => {
  const recipe = recipes[locale];
  const text = [recipe.heading, recipe.milk, recipe.flour, recipe.salt, recipe.step].join('\n');

  it('shows the name and the note of each line and sends all of them unless told otherwise', async () => {
    const { copy, rows, press, review } = open(locale);
    review(text);
    expect(rows()).toHaveLength(5);
    expect(screen.getByRole('switch')).not.toBeChecked();
    for (const shown of [recipe.milkRow, recipe.flourRow, recipe.saltRow]) {
      expect(rows().some((row) => row.querySelector('p')?.textContent === shown)).toBe(true);
    }
    expect(screen.getByText(copy.previewTitle)).toHaveFocus();
    expect(sent()).toEqual([]);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe(text);
  });

  it('leaves out headings and steps in sight, and any of them can be brought back', async () => {
    const { copy, rows, rowOf, press, pressIn, review, onlyIngredients } = open(locale);
    review(text);
    onlyIngredients();
    expect(rows()).toHaveLength(5);
    for (const line of [recipe.heading, recipe.step]) {
      expect(rowOf(line)).toHaveTextContent(copy.leftOut);
    }
    expect(screen.getByRole('status')).toHaveTextContent('3');
    pressIn(rowOf(recipe.step), copy.bringBack);
    expect(rows()[4]).not.toHaveTextContent(copy.leftOut);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe([recipe.milk, recipe.flour, recipe.salt, recipe.step].join('\n'));
  });

  it('keeps edits and decisions through the switch and the way back to the text', async () => {
    const { copy, field, rows, rowOf, press, pressIn, edit, review, onlyIngredients } =
      open(locale);
    review(text);
    pressIn(rowOf(recipe.flourRow), copy.editRow);
    const editing = rowOf(recipe.flourRow);
    edit(editing, recipe.edited);
    // Enter ends the editing and must not confirm the import.
    fireEvent.keyDown(within(editing).getByLabelText(copy.editLabel), { key: 'Enter' });
    expect(screen.queryByLabelText(copy.editLabel)).toBeNull();
    pressIn(rowOf(recipe.saltRow), copy.leaveOut);

    const check = () => {
      expect(rowOf(recipe.editedRow)).toBeVisible();
      expect(rowOf(recipe.salt)).toHaveTextContent(copy.leftOut);
    };
    check();
    onlyIngredients();
    check();
    onlyIngredients();
    check();
    expect(rows()[4]).not.toHaveTextContent(copy.leftOut);
    onlyIngredients();

    press(copy.backToText);
    expect(field().value).toBe(text);
    review(`${text}\n7 Up`);
    expect(rows()).toHaveLength(6);
    check();
    expect(sent()).toEqual([]);

    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      url: '/api/lists/import-text',
      listId: 'list-1',
      requestId: expect.any(String),
      text: [recipe.milk, recipe.edited, '7 Up'].join('\n'),
    });
  });

  it('sends rows of 2000 characters, and asks to shorten 2001 without a request', async () => {
    const { copy, press, rowOf, pressIn, edit, review } = open(locale);
    // Two lines, since a single one this long is not read.
    const first = `${recipe.milk}\n${'y'.repeat(990)}\n`;
    review(first + 'x'.repeat(MAX_IMPORT_TEXT_CHARS + 1 - first.length));
    press(copy.import);
    expect(screen.getByRole('alert')).toHaveTextContent(copy.rowsTooLong.replace('{max}', '2000'));
    expect(network).not.toHaveBeenCalled();

    pressIn(rowOf('Xxx'), copy.editRow);
    edit(rowOf('Xxx'), 'x'.repeat(MAX_IMPORT_TEXT_CHARS - first.length));
    expect(screen.queryByRole('alert')).toBeNull();
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toHaveLength(MAX_IMPORT_TEXT_CHARS);
  });

  it('imports a longer recipe once its ingredients fit', async () => {
    const { copy, press, review, onlyIngredients } = open(locale);
    const long = `${text}\n${`${recipe.step}\n`.repeat(60)}`;
    expect(long.length).toBeGreaterThan(MAX_IMPORT_TEXT_CHARS);
    review(long);
    press(copy.import);
    expect(screen.getByRole('alert')).toBeVisible();
    onlyIngredients();
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe([recipe.milk, recipe.flour, recipe.salt].join('\n'));
  });

  it('asks to shorten a text that is far too long, and keeps it', () => {
    const { copy, field, review } = open(locale);
    const long = 'x\n'.repeat(MAX_REVIEW_TEXT_CHARS / 2);
    review(`${long}y`);
    expect(screen.getByRole('alert')).toHaveTextContent(copy.textTooLong.replace('{max}', '20000'));
    expect(field().value).toBe(`${long}y`);
    expect(network).not.toHaveBeenCalled();
  });

  it('says so when no line names a product, or no row is left', () => {
    const { copy, press, rows, pressIn, review } = open(locale);
    review('---\n* * *');
    expect(screen.getByRole('alert')).toHaveTextContent(copy.noLines);
    review(recipe.milk);
    pressIn(rows()[0], copy.leaveOut);
    expect(screen.getByRole('button', { name: copy.import })).toBeDisabled();
    press(copy.import);
    expect(network).not.toHaveBeenCalled();
  });
});

// FR-1: what the import would divide is one row while the catalog has the whole line.
describe.each<[Locale, string, string[], string]>([
  ['ru', 'соль, морская 1 кг', ['Соль', 'Морская — 1 кг'], 'Соль, морская — 1 кг'],
  ['en', 'salt, sea 1 kg', ['Salt', 'Sea — 1 kg'], 'Sea salt — 1 kg'],
  ['es', 'sal, marina 1 kg', ['Sal', 'Marina — 1 kg'], 'Sal marina — 1 kg'],
])('a line of several names in %s', (locale, text, divided, whole) => {
  const salt = productCard('salt', 'Соль, морская', 'Sea salt', 'exact', { nameEs: 'Sal marina' });
  const shown = (row: HTMLElement) =>
    [...row.querySelectorAll('p')]
      .filter((p) => p.querySelector('.font-semibold'))
      .map((p) => p.textContent);
  const button = (row: HTMLElement, name: string) =>
    within(row).queryByRole('button', { name: new RegExp(`^${name}: `) });

  it('is one row when the catalog has a card for all of it; only the search is asked', async () => {
    found = [salt];
    const { copy, rows, press, review } = open(locale);
    review(`${text}\nMilk`);
    // Until the answer the division is not final.
    expect(shown(rows()[0])).toEqual(divided);
    expect(rows()[0]).toHaveTextContent(copy.divisionChecking);
    await waitFor(() => expect(shown(rows()[0])).toEqual([whole]));
    expect(rows()[0]).not.toHaveTextContent(copy.divisionChecking);
    expect(button(rows()[0], copy.splitSingle)).toBeNull();
    expect(button(rows()[0], copy.splitParts)).toBeVisible();
    // This line only is looked for: with its number and without it.
    const asked = network.mock.calls.map(([url]) => new URL(url, 'http://localhost'));
    expect(asked.map(({ pathname }) => pathname)).toEqual(['/api/search', '/api/search']);
    expect(asked.map(({ searchParams }) => searchParams.get('q')?.toLowerCase())).toEqual([
      text,
      text.replace(' 1 kg', '').replace(' 1 кг', ''),
    ]);
    expect(new Set(asked.map(({ searchParams }) => searchParams.get('locale')))).toEqual(
      new Set([locale])
    );
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ text: `${text}\nMilk` });
    expect(sent()[0].choices).toBeUndefined();
  });

  it('is divided when the catalog has no such card', async () => {
    found = [{ ...salt, match: 'words' }];
    const { copy, rows, review } = open(locale);
    review(text);
    await waitFor(() => expect(rows()[0]).not.toHaveTextContent(copy.divisionChecking));
    expect(shown(rows()[0])).toEqual(divided);
    expect(rows()[0]).not.toHaveTextContent(copy.divisionUnknown);
    expect(button(rows()[0], copy.splitSingle)).toBeVisible();
  });

  it('says that the division is not final when the search fails, and asks again', async () => {
    network.mockImplementationOnce(async () => Response.json({}, { status: 500 }));
    found = [salt];
    const { copy, rows, pressIn, review } = open(locale);
    review(text);
    await waitFor(() => expect(rows()[0]).toHaveTextContent(copy.divisionUnknown));
    expect(shown(rows()[0])).toEqual(divided);
    expect(screen.getByRole('button', { name: copy.import })).toBeEnabled();
    pressIn(rows()[0], messages[locale].catalog.shared.searchRetry);
    await waitFor(() => expect(shown(rows()[0])).toEqual([whole]));
    expect(rows()[0]).not.toHaveTextContent(copy.divisionUnknown);
  });

  it('is not asked about when it is left out, kept as one or divided by the person', async () => {
    const { copy, rows, pressIn, review } = open(locale);
    review(text);
    await waitFor(() => expect(network).toHaveBeenCalledTimes(2));
    pressIn(rows()[0], copy.leaveOut);
    pressIn(rows()[0], copy.bringBack);
    pressIn(rows()[0], copy.splitParts);
    expect(rows().flatMap(shown)).toEqual(divided);
    expect(rows()).toHaveLength(2);
    for (const row of rows()) expect(row).not.toHaveTextContent(copy.divisionChecking);
  });
});

describe('a line too long to be read', () => {
  const headings: Record<Locale, [string, string]> = {
    ru: ['Приготовление:', 'Ингредиенты:'],
    en: ['Instructions:', 'Ingredients:'],
    es: ['Preparación:', 'Ingredientes:'],
  };
  const long = `Milk ${'x'.repeat(1_000)} 2 l`;

  it.each(locales)('stays in and is marked under a heading of steps (%s)', async (locale) => {
    const [steps, ingredients] = headings[locale];
    for (const text of [`${steps}\n${long}`, `${steps}\n${long}\n${ingredients}\nMilk 2 l`]) {
      const { copy, rows, press, review, onlyIngredients } = open(locale);
      review(text);
      onlyIngredients();
      expect(rows()[0]).toHaveTextContent(copy.leftOut);
      expect(rows()[1]).not.toHaveTextContent(copy.leftOut);
      expect(rows()[1]).toHaveTextContent(copy.checkRow.replace('{text}', long));
      press(copy.import);
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0].text.split('\n')[0]).toBe(long);
      cleanup();
      network.mockClear();
    }
  });
});

describe('a row', () => {
  it('emptied by the person is left out and comes back with its text', async () => {
    const { copy, rows, press, pressIn, edit, review } = open('ru');
    review('Молоко 2 л\nХлеб');
    pressIn(rows()[0], copy.editRow);
    edit(rows()[0], '');
    pressIn(rows()[0], copy.editDone);
    expect(rows()[0]).toHaveTextContent(`Молоко 2 л (${copy.leftOut})`);
    pressIn(rows()[0], copy.bringBack);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('Молоко 2 л\nХлеб');
  });

  it('with several products shows each, and can be divided or kept as one', async () => {
    const { copy, rows, press, pressIn, review } = open('ru');
    review('молоко 2 л, хлеб');
    await waitFor(() => expect(rows()[0]).not.toHaveTextContent(copy.divisionChecking));
    expect([...rows()[0].querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'Молоко — 2 л',
      'Хлеб',
    ]);
    pressIn(rows()[0], copy.splitSingle);
    expect(rows()[0]).toHaveTextContent(copy.oneItem);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({
      text: 'молоко 2 л, хлеб',
      choices: [{ line: 0, single: true }],
    });
  });

  it('keeps its edit when an equal line above it is taken out of the text', async () => {
    const { copy, rows, press, pressIn, edit, review } = open('en');
    review('Milk\nBread\nMilk');
    for (const [index, value] of [
      [0, 'Milk 1 l'],
      [2, 'Milk 2 l'],
    ] as const) {
      pressIn(rows()[index], copy.editRow);
      edit(rows()[index], value);
      pressIn(rows()[index], copy.editDone);
    }
    press(copy.backToText);
    review('Bread\nMilk');
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('Bread\nMilk 2 l');
  });

  it('is marked when nobody can tell whose edit it keeps, until the person acts on it', () => {
    const { copy, rows, press, pressIn, edit, review } = open('en');
    review('Milk\nMilk');
    for (const index of [0, 1]) {
      pressIn(rows()[index], copy.editRow);
      edit(rows()[index], `Milk ${index + 1} l`);
      pressIn(rows()[index], copy.editDone);
    }
    press(copy.backToText);
    review('Milk');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent('Check this line. In the text: Milk');
    pressIn(rows()[0], copy.leaveOut);
    expect(rows()[0]).not.toHaveTextContent('Check this line');
  });

  it.each(locales)('with only a temperature is in sight and never sent (%s)', async (locale) => {
    const { copy, rows, press, review, onlyIngredients } = open(locale);
    review('180°');
    expect(screen.getByRole('alert')).toHaveTextContent(copy.noLines);
    review('180°\n---\nMilk 2 l');
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toHaveTextContent(`180° (${copy.leftOut})`);
    expect(within(rows()[0]).queryByRole('button')).toBeNull();
    onlyIngredients();
    expect(rows()[0]).toHaveTextContent(`180° (${copy.leftOut})`);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('Milk 2 l');
  });

  it.each(locales)('without a product stays in sight until it is edited (%s)', async (locale) => {
    const { copy, rows, press, pressIn, edit, review, onlyIngredients } = open(locale);
    review('Milk\n2 |\nBread 1 pc\n180°\n---');
    for (const _mode of ['all the lines', 'only the ingredients']) {
      expect(rows()).toHaveLength(4);
      expect(rows()[1]).toHaveTextContent(`2 | (${copy.leftOut})`);
      expect(rows()[1]).toHaveTextContent(copy.noProduct);
      expect(within(rows()[1]).getAllByRole('button')).toHaveLength(1);
      expect(rows()[3]).not.toHaveTextContent(copy.noProduct);
      onlyIngredients();
    }
    // The editor stays open while there is no name yet.
    pressIn(rows()[1], copy.editRow);
    edit(rows()[1], '2 | k');
    edit(rows()[1], '2 |');
    edit(rows()[1], '2');
    pressIn(rows()[1], copy.editDone);
    expect(rows()[1]).toHaveTextContent(`2 (${copy.leftOut})`);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('Milk\nBread 1 pc');
    cleanup();

    const again = open(locale);
    again.review('Milk\n2 |');
    again.pressIn(again.rows()[1], copy.editRow);
    again.edit(again.rows()[1], 'Kefir 2 l');
    expect(again.rows()[1]).toHaveTextContent('Kefir — 2 l');
    expect(again.rows()[1]).not.toHaveTextContent(copy.noProduct);
    again.press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1].text).toBe('Milk\nKefir 2 l');
  });

  it('of a number and a multiplication sign stays in sight until it is edited', async () => {
    const signs = ['4 x', '3x', 'x 4', 'x', '×', '4 ×', '4 \u0445', '3\u0425'];
    const { copy, rows, press, pressIn, edit, review, onlyIngredients } = open('en');
    review(['Milk', ...signs, 'Bread 1 pc'].join('\n'));
    for (const _mode of ['all the lines', 'only the ingredients']) {
      expect(rows()).toHaveLength(signs.length + 2);
      signs.forEach((sign, index) => {
        expect(rows()[index + 1]).toHaveTextContent(`${sign} (${copy.leftOut})`);
        expect(rows()[index + 1]).toHaveTextContent(copy.noProduct);
      });
      onlyIngredients();
    }
    pressIn(rows()[1], copy.editRow);
    edit(rows()[1], '4 x eggs');
    expect(rows()[1]).not.toHaveTextContent(copy.noProduct);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('Milk\n4 x eggs\nBread 1 pc');
  });

  it('with the code of a product is sent beside a line of quantities', async () => {
    const { copy, rows, press, review } = open('en');
    review('X-100\n4 x, x 4\nX-100; Milk\nX5');
    expect(rows()[1]).toHaveTextContent(copy.noProduct);
    for (const at of [0, 2, 3]) expect(rows()[at]).not.toHaveTextContent(copy.noProduct);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('X-100\nX-100; Milk\nX5');
  });

  it('that may be misread shows the original and stays marked with the ingredients only', () => {
    const { rows, onlyIngredients, review } = open('en');
    review('Milk 2 |\nEggs 10');
    onlyIngredients();
    expect(rows()[0]).toHaveTextContent('Milk — 2 |');
    expect(rows()[0]).toHaveTextContent('Check this line. In the text: Milk 2 |');
    expect(rows()[1]).not.toHaveTextContent('Check this line');
  });

  it('about a cut says what it becomes, and with a card shows the note as it will be written', async () => {
    const pork = productCard('pork', 'Свинина', 'Pork');
    const neck = {
      ...pork,
      id: 'pork-2',
      matchedVariant: cardVariant('neck', 'Шея', 'Neck'),
    };
    found = [pork, neck];
    const { copy, rows, pressIn, review } = open('ru');
    const take = async (name: string) => {
      pressIn(rows()[0], copy.editRow);
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
      return rows()[0].querySelector('p')?.textContent;
    };
    review('свиная шея 600 г');
    expect(rows()[0]).toHaveTextContent('Свиная шея — 600 г');
    expect(rows()[0]).toHaveTextContent('Свинина, заметка «шея, 600 г»');
    expect(await take('Свинина \\(Шея\\)')).toBe('Свинина (Шея) — 600 г');
    expect(await take('Свинина(?! \\()')).toBe('Свинина — шея, 600 г');
    pressIn(rows()[0], copy.withoutCard);
    expect(rows()[0]).toHaveTextContent('Свиная шея — 600 г');
  });
});

// Stage 3, FR-1 and FR-2: a piece without a name belongs to nobody for sure.
describe('a line with a piece without a name', () => {
  const text = 'Milk 2 l; 500 g, Sugar';

  it.each(locales)('says so, and is one product when the person says so (%s)', async (locale) => {
    const { copy, rows, pressIn, press, review } = open(locale);
    review(text);
    await waitFor(() => expect(rows()[0]).not.toHaveTextContent(copy.divisionChecking));
    expect(rows()[0]).toHaveTextContent(copy.sharedLine);
    pressIn(rows()[0], copy.splitSingle);
    expect(rows()[0]).not.toHaveTextContent(copy.sharedLine);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ text, choices: [{ line: 0, single: true }] });
  });

  it('is not marked when the catalog has all of it', async () => {
    found = [productCard('set', 'Набор', 'Set', 'exact')];
    const { copy, rows, review } = open('en');
    review(text);
    await waitFor(() => expect(rows()[0]).toHaveTextContent(copy.fromCatalog));
    expect(rows()[0]).not.toHaveTextContent(copy.sharedLine);
  });

  it('is sent once for all its products, so a long line can be divided', async () => {
    const names = Array.from({ length: 25 }, (_, index) => `Product${'x'.repeat(index)}`);
    const long = `500 g; ${names.join(', ')}`;
    expect(long.length * names.length).toBeGreaterThan(MAX_IMPORT_TEXT_CHARS);
    const { copy, rows, pressIn, press, review } = open('en');
    review(`${long}\nMilk`);
    pressIn(rows()[0], copy.splitParts);
    expect(rows()).toHaveLength(26);
    pressIn(rows()[1], copy.leaveOut);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe(`${long}\nMilk`);
    expect(sent()[0].choices).toEqual(
      names.flatMap((_, part) => (part === 1 ? [] : [{ line: 0, part }]))
    );
  });

  it('typed twice is two lines', async () => {
    const { copy, rows, pressIn, press, review } = open('en');
    review(`${text}\n${text}`);
    pressIn(rows()[0], copy.splitParts);
    pressIn(rows()[2], copy.splitParts);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({
      text: `${text}\n${text}`,
      choices: [0, 1].flatMap((line) => [0, 1].map((part) => ({ line, part }))),
    });
  });

  it('that names every product divides into lines of their own, as before', async () => {
    const { copy, rows, pressIn, press, review } = open('en');
    review('Milk 2 l; Bread 1 pc');
    expect(rows()[0]).not.toHaveTextContent(copy.sharedLine);
    pressIn(rows()[0], copy.splitParts);
    press(copy.import);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toBe('Milk 2 l\nBread 1 pc');
    expect(sent()[0].choices).toBeUndefined();
  });
});

// Stage 3, FR-7.
describe('AC-6: a hint for a part of a line', () => {
  const text = 'salt, sea';
  const part = productCard('sea', 'Морская', 'Sea');
  const whole = productCard('salt', 'Соль, морская', 'Sea salt');
  /** The search of the whole line waits for the test; the one of a part answers at once. */
  const hold = () => {
    const waiting: Array<(answer: Response) => void> = [];
    network.mockImplementation(async (url: string) => {
      const term = new URL(url, 'http://localhost').searchParams.get('q')?.toLowerCase();
      if (term !== text) return Response.json(term === 'sea' ? [part] : []);
      return new Promise<Response>((resolve) => waiting.push(resolve));
    });
    return async (answer: () => Response) => {
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      for (const resolve of waiting.splice(0)) resolve(answer());
    };
  };
  const start = () => {
    const window = open('en');
    window.review(text);
    window.pressIn(window.rows()[0], window.copy.editRow);
    const field = screen.getByLabelText<HTMLInputElement>(window.copy.editLabel);
    field.setSelectionRange(text.length, text.length);
    fireEvent.select(field);
    return window;
  };
  const hint = () => screen.queryByRole('button', { name: /^Sea(?! salt)/ });
  const askedForPart = () =>
    waitFor(() => expect(network.mock.calls.some(([url]) => /[?&]q=sea&/i.test(url))).toBe(true));
  /** Time for an answer to reach the screen. */
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));

  it('is not offered while the whole line is looked for, nor after that search fails', async () => {
    const answer = hold();
    start();
    await askedForPart();
    await settle();
    expect(hint()).toBeNull();
    await answer(() => Response.json({}, { status: 500 }));
    await screen.findByText(new RegExp(messages.en.catalog.shared.searchFailed));
    await settle();
    expect(hint()).toBeNull();
  });

  it('is not offered when the catalog has the whole line', async () => {
    const answer = hold();
    const { rows, copy } = start();
    await askedForPart();
    await settle();
    expect(hint()).toBeNull();
    await answer(() => Response.json([whole]));
    fireEvent.click(await screen.findByRole('button', { name: /^Sea salt/ }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent(copy.fromCatalog);
  });

  it('is offered once the catalog says that it has no such line', async () => {
    const answer = hold();
    const { rows } = start();
    await askedForPart();
    await answer(() => Response.json([]));
    await waitFor(() => expect(hint()).toBeVisible());
    fireEvent.click(hint()!);
    expect(rows()).toHaveLength(2);
  });
});
