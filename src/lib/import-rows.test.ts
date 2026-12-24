import { describe, expect, it } from 'vitest';
import { productCard } from '@/test/product-cards';
import catalogue from '@/i18n/catalog-es.json';
import snapshot from '../../docs/emoji-batches/catalog-snapshot-2026-11-25.json';
import { isWithoutProduct, MAX_REVIEW_TEXT_CHARS, parseImportLine } from './import-lines';
import { divideRow, previewRows, rowsToSend, showRows, type PreviewRow } from './import-rows';

// AGE-2096, FR-1: what a person did with a line stays with that line when the text is changed.

let keys = 0;
const newKey = () => keys++;
const rowsOf = (lines: string[], former: PreviewRow[] = []) =>
  previewRows(lines.join('\n'), former, newKey);
const sent = (rows: PreviewRow[]) => rowsToSend(showRows(rows, false));
const texts = (rows: PreviewRow[]) => sent(rows).map(({ text }) => text);
const checks = (rows: PreviewRow[]) => showRows(rows, false).map(({ check }) => check);
const edit = (rows: PreviewRow[], texts: Record<number, string>) =>
  rows.map((row, index) =>
    texts[index] ? { ...row, text: texts[index], decided: 'in' as const } : row
  );

describe('repeated lines', () => {
  it('the scenario of the review: the edit of the line that stays is the one that stays', () => {
    const rows = edit(rowsOf(['Milk', 'Bread', 'Milk']), { 0: 'Milk 1 l', 2: 'Milk 2 l' });
    expect(texts(rowsOf(['Bread', 'Milk'], rows))).toEqual(['Bread', 'Milk 2 l']);
    expect(texts(rowsOf(['Milk', 'Bread'], rows))).toEqual(['Milk 1 l', 'Bread']);
    expect(checks(rowsOf(['Bread', 'Milk'], rows))).toEqual([false, false]);
  });

  // Three equal lines between two others; one of the three carries the decision.
  const repeated = 'milk, bread';
  const lines = [repeated, 'Tea', repeated, 'Salt', repeated];
  const places = { first: 0, middle: 2, last: 4 };
  const card = productCard('milk', 'Молоко', 'Milk');
  const decisions: Record<string, (row: PreviewRow) => PreviewRow[]> = {
    'an edited text': (row) => [{ ...row, text: 'milk 2 l', decided: 'in' }],
    'a line left out': (row) => [{ ...row, decided: 'out' }],
    'a line brought back': (row) => [{ ...row, decided: 'in' }],
    'one item': (row) => [{ ...row, single: true, decided: 'in' }],
    'a divided line': (row) => divideRow(showRows([row], false)[0], newKey),
    'a taken card': (row) => [{ ...row, card, decided: 'in' }],
  };
  const touched = (row: PreviewRow) =>
    !!row.decided || !!row.single || !!row.card || row.text !== row.source;
  /** The lines of the new text that carry a decision. */
  const carrying = (rows: PreviewRow[]) => [
    ...new Set(rows.filter(touched).map(({ origin }) => origin)),
  ];
  const cases = Object.keys(decisions).flatMap((kind) =>
    Object.entries(places).map(([place, at]) => [kind, place, at] as const)
  );
  const decide = (kind: string, at: number) =>
    rowsOf(lines).flatMap((row, index) => (index === at ? decisions[kind](row) : [row]));

  it.each(cases)('%s on the %s one survives the removal of another line', (kind, _place, at) => {
    const rows = decide(kind, at);
    const own = rows.filter(touched).map(({ key }) => key);
    lines.forEach((_line, gone) => {
      const next = rowsOf(lines.toSpliced(gone, 1), rows);
      if (gone === at) return expect(carrying(next)).toEqual([]);
      expect(carrying(next)).toEqual([gone < at ? at - 1 : at]);
      expect(next.filter(touched).map(({ key }) => key)).toEqual(own);
      expect(checks(next)).not.toContain(true);
    });
  });

  it.each(cases)('%s on the %s one survives an added equal line', (kind, _place, at) => {
    const rows = decide(kind, at);
    for (let place = 0; place <= lines.length; place += 1) {
      const next = rowsOf(lines.toSpliced(place, 0, repeated), rows);
      const [line, ...more] = carrying(next);
      expect(more).toEqual([]);
      // Beside the new line its equal neighbour cannot be told from it, and nothing is lost.
      const now = place <= at ? at + 1 : at;
      expect(place === at || place === at + 1 ? [at, at + 1] : [now]).toContain(line);
      expect(checks(next)).not.toContain(true);
    }
  });

  it.each(cases)('%s on the %s one survives any move of a line', (kind, _place, at) => {
    const rows = decide(kind, at);
    lines.forEach((line, from) => {
      for (let to = 0; to < lines.length; to += 1) {
        const next = rowsOf(lines.toSpliced(from, 1).toSpliced(to, 0, line), rows);
        expect(carrying(next)).toHaveLength(1);
        expect(checks(next)).not.toContain(true);
      }
    });
  });
});

describe('when the text does not tell which of the equal lines is gone', () => {
  it.each([
    ['two in a row', ['Milk', 'Milk'], { 0: 'Milk 1 l', 1: 'Milk 2 l' }, ['Milk']],
    ['two before another line', ['Milk', 'Milk', 'Tea'], { 0: 'Milk 1 l' }, ['Milk', 'Tea']],
    ['the line between them went too', ['Milk', 'Tea', 'Milk'], { 2: 'Milk 2 l' }, ['Milk']],
    ['one of three', ['Milk', 'Milk', 'Milk'], { 1: 'Milk 2 l' }, ['Milk', 'Milk']],
  ])('%s: one edit stays and the row is marked', (_name, lines, edits, left) => {
    const next = rowsOf(left, edit(rowsOf(lines), edits));
    const kept = texts(next).filter((text) => (Object.values(edits) as string[]).includes(text));
    expect(kept).toHaveLength(1);
    expect(checks(next)[texts(next).indexOf(kept[0])]).toBe(true);
  });

  it('a line left out is marked too, and nothing is marked when the decisions are the same', () => {
    const [one, two] = rowsOf(['Milk', 'Milk']);
    const [row] = showRows(rowsOf(['Milk'], [{ ...one, decided: 'out' }, two]), false);
    expect(row).toMatchObject({ out: true, check: true });
    expect(checks(rowsOf(['Milk'], [one, two]))).toEqual([false]);
    const both = edit([one, two], { 0: 'Milk 1 l', 1: 'Milk 1 l' });
    expect(checks(rowsOf(['Milk'], both))).toEqual([false]);
  });
});

describe('a line without a letter', () => {
  it('that is a temperature or a time is shown as left out and never sent', () => {
    const rows = rowsOf(['180°', '1:20', '180º', '---', 'Milk 2 l']);
    expect(rows.map(({ source }) => source)).toEqual(['180°', '1:20', '180º', 'Milk 2 l']);
    for (const only of [false, true]) {
      const shown = showRows(rows, only);
      expect(shown.map(({ out }) => out)).toEqual([true, true, true, false]);
      expect(rowsToSend(shown)).toEqual([{ text: 'Milk 2 l' }]);
    }
    const back = rows.map((row) => ({ ...row, decided: 'in' as const }));
    expect(texts(back)).toEqual(['Milk 2 l']);
  });
});

// Stage 3, FR-4.
describe('a line without a product name', () => {
  // Stage 4, FR-1: the second row has the signs, also the Cyrillic letters that look like them.
  it.each([
    ...['2 |', '12', '½', '500 g', '2 шт', '2 uds', '|', '🥛', '2 |, 500 g'],
    ...['4 x', '3x', 'x 4', 'x', 'X', '×', '4 ×', '4 \u0445', '3\u0425', '\u0445'],
    ...['- 4 x', '1. x', '1/2 x', '2–3 x', '1,5 x', '~4 x', '4 x.', '4 x, 3x', '2 x 3 x'],
    ...[
      'x4',
      '\u04454',
      '×5',
      'X 4',
      '4X',
      '4 x x 4',
      'x x',
      'x, x',
      '4 x 3',
      '- x 4',
      '4 x,',
      'x 2–3',
    ],
    ...['4 x, x 4', 'x 4, x 4', 'x 4; 3x', '4 x; 5; x 4', '500 g, x 4', 'x 4, 500 g'],
    ...[
      '4 x 3 x 2',
      '4 x 3 4 x 3',
      '4 x 3 2 x',
      'x 4 x 3 x4',
      '4x 3',
      'x.',
      'x 4 3 x 2.',
      '4 x 3 500 g',
      '5, 4 x, 6, x 4',
    ],
  ])('"%s" is in sight, marked, left out for good and never sent', (text) => {
    const rows = rowsOf(['Milk', text, 'Bread 1 pc']);
    expect(rows.map(({ source }) => source)).toEqual(['Milk', text, 'Bread 1 pc']);
    const back = rows.map((row) => ({ ...row, decided: 'in' as const }));
    for (const only of [false, true]) {
      for (const all of [rows, back]) {
        const shown = showRows(all, only);
        expect(shown[1]).toMatchObject({ out: true, check: true });
        expect(rowsToSend(shown)).toEqual([{ text: 'Milk' }, { text: 'Bread 1 pc' }]);
      }
    }
  });

  it.each(['---', '=====', '* * *', '…', '•', '☐', '───', ',;', '  '])(
    '"%s" is only a separator and is not shown',
    (text) => {
      expect(rowsOf(['Milk', text, 'Bread']).map(({ source }) => source)).toEqual([
        'Milk',
        'Bread',
      ]);
    }
  );

  it('becomes a product when it is edited, or when a card says that it is one', () => {
    const rows = rowsOf(['2 |', '7 Sticks']);
    expect(sent(edit(rows, { 0: 'Milk 2 l' }))).toEqual([{ text: 'Milk 2 l' }]);
    const card = productCard('sticks', '7 Sticks', '7 Sticks');
    expect(sent([rows[0], { ...rows[1], card }])).toEqual([
      { text: '7 Sticks', choice: { pick: { productId: 'sticks', variantId: null } } },
    ]);
  });

  it('does not change what the rules say about its neighbours', () => {
    const verdicts = (lines: string[]) =>
      showRows(rowsOf(lines), true)
        .filter(({ source }) => source !== '2 |')
        .map(({ out, check }) => [out, check]);
    const recipe = ['Borscht', 'Beetroot 2 pcs', 'Cabbage 500 g', 'Chop the cabbage.'];
    expect(verdicts(recipe.toSpliced(2, 0, '2 |'))).toEqual(verdicts(recipe));
  });
});

// Stage 4, FR-1 and INV-1.
describe('a multiplication sign', () => {
  it('in a piece without a name leaves the whole line to each product', () => {
    const line = 'Milk 2 l; 4 x, Sugar';
    const products = parseImportLine(line).parts.map(({ name, note }) => [name, note]);
    expect(products).toEqual([
      ['Milk', line],
      ['Sugar', line],
    ]);
  });

  it.each([
    ['Milk, 4 x', 'Milk', '4 x'],
    ['4 \u0445; Milk', 'Milk', '4 \u0445'],
    ['Milk 2 l; x', 'Milk', '2 l, x'],
    // As before: the count at the end.
    ['Milk, x 4', 'Milk', '4'],
    ['Milk, x 4.', 'Milk', '4'],
    ['Milk; x 4;', 'Milk', '4'],
    ['Milk, x 4, 500 g', 'Milk', '4, 500 g'],
    ['Milk; - x', 'Milk', '- x'],
  ])('in a piece of "%s" is a note of the only product', (text, name, note) => {
    expect(parseImportLine(text)).toMatchObject({ name, note, parts: [] });
  });

  // A dash, a slash, a full stop or a colon beside the sign, and a capital sign with a number right
  // behind it: the name or the code of a product.
  it.each([
    ['X-100', 'X-100'],
    ['x-100', 'X-100'],
    ['X–100', 'X–100'],
    ['X - 100', 'X', '100'],
    ['X/2', 'X/2'],
    ['X.5', 'X.5'],
    ['X:3', 'X:3'],
    ['4-x', '4-x'],
    ['100-X', '100-X'],
    ['X5', 'X5'],
    ['X100', 'X100'],
    ['\u04255', '\u04255'],
    ['4x4', '4x4', '4x4'],
    ['x86-64', 'X86-64'],
    ['4x3x2', '4x3x2'],
  ])('in "%s" may be a name, so the line is a product as before', (code, name, note?: string) => {
    const products = (text: string) =>
      parseImportLine(text).parts.map((one) => [one.name, one.note]);
    const [own, milk, bread] = [
      [name, note],
      ['Milk', undefined],
      ['Bread', undefined],
    ];
    expect(parseImportLine(code)).toMatchObject({ name, parts: [] });
    expect(parseImportLine(code).note).toBe(note);
    expect(products(`${code}; Milk`)).toEqual([own, milk]);
    expect(products(`${code}, Milk, Bread`)).toEqual([own, milk, bread]);
    for (const text of [code, `${code}; Milk`, `${code}, Milk, Bread`]) {
      expect(isWithoutProduct(text)).toBe(false);
      for (const only of [false, true]) {
        const [row] = showRows(rowsOf([text]), only);
        expect(row).toMatchObject({ out: false, unnamed: false });
        expect(rowsToSend([row])).toEqual([{ text }]);
      }
    }
  });

  const LONG = ['4 x 3 x 2 ', '4 x 3 4 x 3 ', 'x x4 4x ', '1,1,', '1 000,', 'x4,4x ', '1 1/2 – '];
  it('is looked for in a bounded time', () => {
    const started = performance.now();
    for (const piece of ['x 4 ', '4 x ', 'x ', '1 ', '1 000 ', '4 x 3 ', '1/2 - ', '~ ', ...LONG]) {
      parseImportLine(`${piece.repeat(240).slice(0, 960)}y`);
    }
    // About 0.1 s; the rest is for a busy machine.
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('beside a name is read as before', () => {
    expect(parseImportLine('Milk 4 x')).toMatchObject({ name: 'Milk 4 x', parts: [] });
    expect(parseImportLine('Milk 4 x').note).toBeUndefined();
    expect(parseImportLine('3 x eggs')).toMatchObject({ name: 'Eggs', note: '3 x', parts: [] });
  });

  it.each([
    ...['7 Up', 'XL', '4 xl', 'Xylitol', '3 x eggs', 'хек', 'х/б', 'Milk 4 x', 'XX', '4 xx'],
    ...['x 500 g', 'X & Y', 'X+', 'x to taste', '4 y', '4 k', '[x]', '[x] Milk'],
  ])('"%s" is no line without a product', (text) => {
    expect(isWithoutProduct(text)).toBe(false);
    expect(texts(rowsOf([text]))).toEqual([text]);
  });

  it('is not seen in any name of the catalogue', () => {
    const names = [
      ...catalogue.flatMap(({ ru, en, es }) => [ru, en, es]),
      ...snapshot.categories.flatMap(({ products }) =>
        products.flatMap(({ name, nameEn }) => [name, nameEn])
      ),
    ];
    expect(names.length).toBeGreaterThan(4_000);
    expect(names.filter(isWithoutProduct)).toEqual([]);
  });
});

// Whatever the form of a count, it is never a product and never takes the name of one beside it. The
// expectations come from the meaning: `numbers` are written beside each form.
describe('counts with a multiplication sign in every place of a line', () => {
  type Count = { text: string; numbers: string[] };
  const few: Count[] = [
    { text: '4 x', numbers: ['4'] },
    { text: '3x', numbers: ['3'] },
    { text: 'x 5', numbers: ['5'] },
    { text: 'x6', numbers: ['6'] },
    { text: 'x', numbers: [] },
    { text: '4 x 3', numbers: ['4', '3'] },
    { text: '2–3 \u0445', numbers: ['2', '3'] },
  ];
  const forms: Count[] = [
    ...few,
    { text: '1/2 x', numbers: ['1/2'] },
    { text: '1,5 x', numbers: ['1,5'] },
    { text: '~4 X', numbers: ['4'] },
    { text: 'X 21', numbers: ['21'] },
    { text: 'x 0', numbers: ['0'] },
    { text: '0 x 3', numbers: ['0', '3'] },
    { text: 'x 1 000', numbers: ['1 000'] },
    { text: 'x 7–8', numbers: ['7', '8'] },
    { text: '\u04459', numbers: ['9'] },
    { text: '×', numbers: [] },
    { text: '2 × 3 × 4', numbers: ['2', '3', '4'] },
  ];
  const list = (counts: Count[], between: string): Count => ({
    text: counts.map(({ text }) => text).join(between),
    numbers: counts.flatMap(({ numbers }) => numbers),
  });
  const lists = [' ', ', ', '; '].flatMap((between) => [
    ...forms.flatMap((a) => forms.map((b) => list([a, b], between))),
    ...few.flatMap((a) => few.flatMap((b) => few.map((c) => list([a, b, c], between)))),
  ]);
  const every = [...forms, ...lists].flatMap((one) => [one, { ...one, text: `${one.text}.` }]);
  /** The forms, and what a failure shows of them. */
  const wrong = (isRight: (count: Count) => boolean) =>
    every.filter((one) => !isRight(one)).map(({ text }) => text);

  it('alone is in sight and never sent', () => {
    expect(every.length).toBeGreaterThan(3_000);
    expect(
      wrong(({ text }) =>
        [false, true].every((only) => {
          const shown = showRows(rowsOf([text]), only);
          return shown.length === 1 && shown[0].unnamed && rowsToSend(shown).length === 0;
        })
      )
    ).toEqual([]);
  });

  it.each<[string, (count: string) => string]>([
    ['Milk, C', (count) => `Milk, ${count}`],
    ['C, Milk', (count) => `${count}, Milk`],
    ['Milk 2 l, C', (count) => `Milk 2 l, ${count}`],
  ])('in "%s" is a note of the only product', (_place, line) => {
    expect(
      wrong(({ text, numbers }) => {
        const { name, note = '', parts } = parseImportLine(line(text));
        const all = numbers.every((number) => note.includes(number));
        return name === 'Milk' && parts.length === 0 && all;
      })
    ).toEqual([]);
  });

  it.each<[string, (count: string) => string]>([
    ['Milk, C; Bread', (count) => `Milk, ${count}; Bread`],
    ['C; Milk; Bread', (count) => `${count}; Milk; Bread`],
    ['Milk; Bread, C', (count) => `Milk; Bread, ${count}`],
    ['Milk; C; Bread', (count) => `Milk; ${count}; Bread`],
    ['Milk 2 l, C; Bread', (count) => `Milk 2 l, ${count}; Bread`],
  ])('in "%s" leaves both names, each with the whole line', (_place, line) => {
    expect(
      wrong(({ text }) => {
        const [milk, bread, ...more] = parseImportLine(line(text)).parts;
        const names = milk?.name === 'Milk' && bread?.name === 'Bread' && more.length === 0;
        return names && [milk, bread].every(({ note }) => note === line(text));
      })
    ).toEqual([]);
  });

  it.each(['x4, ~', '~, x4', 'x 4, 7', '7; x4', 'x4; 4-', '4 x; 5:', '2, 4 x, 3', '* x4', '- - x'])(
    'a piece without a word beside a count, "%s", takes no name either',
    (count) => {
      for (const line of [
        `Milk, ${count}; Bread`,
        `${count}; Milk; Bread`,
        `Milk; ${count}; Bread`,
      ]) {
        expect(parseImportLine(line).parts).toMatchObject([
          { name: 'Milk', note: line },
          { name: 'Bread', note: line },
        ]);
      }
    }
  );

  it.each(['4x4', '4x3x2', 'X5', 'X-100'])(
    'the code "%s" keeps its name beside a count',
    (code) => {
      for (const count of ['4 x 3', 'x 4', '4 x x 4', '7, 4 x']) {
        for (const text of [`${code}, ${count}`, `${count}; ${code}`]) {
          const names = parseImportLine(`Milk; ${text}; Bread`).parts.map(({ name }) => name);
          expect(names).toEqual(['Milk', code, 'Bread']);
        }
      }
    }
  );

  it('a name with a number keeps it beside a count', () => {
    const names = parseImportLine('7 Up, x 4; Bread').parts.map(({ name }) => name);
    expect(names).toEqual(['7 Up', 'Bread']);
  });

  it.each([
    ['X-100', 'X-100'],
    ['X5', 'X5'],
    ['4x4', '4x4'],
    ['X/2', 'X/2'],
    ['x86-64', 'X86-64'],
  ])('the code "%s" is a product in each of them, as before', (code, name) => {
    const names = (line: string) => parseImportLine(line).parts.map((part) => part.name);
    expect(texts(rowsOf([code]))).toEqual([code]);
    expect(names(`Milk, ${code}`)).toEqual(['Milk', name]);
    expect(names(`${code}, Milk`)).toEqual([name, 'Milk']);
    expect(names(`Milk, ${code}; Bread`)).toEqual(['Milk', name, 'Bread']);
    expect(names(`${code}; Milk; Bread`)).toEqual([name, 'Milk', 'Bread']);
    expect(names(`Milk; Bread, ${code}`)).toEqual(['Milk', 'Bread', name]);
    expect(names(`Milk; ${code}; Bread`)).toEqual(['Milk', name, 'Bread']);
    expect(names(`Milk 2 l, ${code}; Bread`)).toEqual(['Milk', name, 'Bread']);
  });
});

describe('the longest text', () => {
  const count = MAX_REVIEW_TEXT_CHARS / 2;
  const took = (run: () => void) => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };
  it.each<[string, (index: number) => string]>([
    ['equal lines', () => 'a'],
    ['two lines in turn', (index) => 'ab'[index % 2]],
    ['a few lines over and over', (index) => 'abcdefg'[(index * index) % 7]],
  ])(
    'of %s is compared in a bounded time',
    (_name, line) => {
      const lines = Array.from({ length: count - 2 }, (_, index) => line(index));
      const rows = edit(rowsOf(['x', ...lines]), { 5: 'milk' });
      // Another first and last line, so that nothing can be set aside as equal ends.
      const changed = ['y', ...lines.slice(3).reverse(), 'z'];
      let next: PreviewRow[] = [];
      // About 0.1 s; the rest is for a busy machine.
      expect(took(() => (next = rowsOf(changed, rows)))).toBeLessThan(3_000);
      expect(next).toHaveLength(changed.length);
      // The edit is kept, and marked when one of the lines equal to it is gone.
      expect(next.some(({ text }) => text === 'milk')).toBe(true);
      const equal = (all: string[]) => all.filter((one) => one === lines[4]).length;
      expect(checks(next).includes(true)).toBe(equal(changed) < equal(lines));
    },
    60_000
  );

  it('keeps an edit in its place when a long text loses one line', () => {
    const lines = Array.from({ length: 1_800 }, (_, index) => `item${index % 900}`);
    const rows = edit(rowsOf(lines), { 100: 'first', 1_000: 'second' });
    const next = rowsOf(lines.toSpliced(50, 1), rows);
    expect(next[99].text).toBe('first');
    expect(next[999].text).toBe('second');
  });
});
