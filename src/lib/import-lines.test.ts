import { describe, expect, it } from 'vitest';
import { localizedName } from './catalog-name';
import {
  importLineAt,
  noteFor,
  parseImportLine,
  parseImportText,
  readIngredients,
} from './import-lines';
import { ANIMALS } from './import-words';

describe('parseImportLine (AGE-1979, FR-9)', () => {
  it.each([
    ['Кефир 1,5 л', 'Кефир', '1,5 л'],
    ['- Молоко 2L', 'Молоко', '2L'],
    ['1. Помидоры 500г', 'Помидоры', '500г'],
    ['2) [ ] Сыр моцарелла', 'Сыр моцарелла', undefined],
    ['Сливки 20% (для супа)', 'Сливки', '20%, для супа'],
    ['молоко, 2 шт', 'Молоко', '2 шт'],
    ['молоко 2', 'Молоко', '2'],
    ['Milk x2', 'Milk', '2'],
    ['Молоко,', 'Молоко', undefined],
    ['творог (5%, 200 г)', 'Творог', '5%, 200 г'],
    ['2 шт', '2 шт', '2 шт'],
    ['сливки 33%', 'Сливки', '33%'],
    ['Молоко (2.5%)', 'Молоко', '2.5%'],
    ['Хлеб белый', 'Хлеб белый', undefined],
    ['Сыр 2 шт. (50%)', 'Сыр', '2 шт, 50%'],
  ])('reads "%s" as one product', (text, name, note) => {
    const line = parseImportLine(text);
    expect(line).toMatchObject({ text, name, parts: [] });
    expect(line.note).toBe(note);
  });

  it.each([
    ['молоко, хлеб', [['Молоко'], ['Хлеб']]],
    ['молоко; хлеб 2 шт', [['Молоко'], ['Хлеб', '2 шт']]],
    ['кефир 1,5 л, хлеб', [['Кефир', '1,5 л'], ['Хлеб']]],
    [
      '- молоко, 2 шт, хлеб (белый, свежий);',
      [
        ['Молоко', '2 шт'],
        ['Хлеб', 'белый, свежий'],
      ],
    ],
    ['Сок яблочный, осветлённый', [['Сок яблочный'], ['Осветлённый']]],
  ])('keeps the whole line and its parts for "%s"', (text, parts) => {
    const line = parseImportLine(text);
    expect(line.text).toBe(text);
    expect(line.parts.map(({ name, note }) => (note ? [name, note] : [name]))).toEqual(parts);
  });

  it('reads a part the same way when it becomes a line of its own', () => {
    for (const part of parseImportLine('молоко, 2 шт; хлеб 1,5 кг; сыр').parts) {
      expect(parseImportLine(part.text)).toEqual({ ...part, parts: [] });
    }
  });

  it('drops only lines without a letter', () => {
    const lines = parseImportText('Молоко 2 шт\r\n\n---\n 12 \nХлеб');
    expect(lines.map(({ text }) => text)).toEqual(['Молоко 2 шт', 'Хлеб']);
  });
});

describe('the line under the caret', () => {
  const text = 'молоко 2 л\n- сыр, хлеб 2 шт; соль\n\nчай';
  const at = (word: string) => importLineAt(text, text.indexOf(word) + word.length)!;

  it('finds the line, and the part of a composite line', () => {
    expect(at('молоко').line).toMatchObject({ name: 'Молоко', note: '2 л', parts: [] });
    expect(importLineAt(text, 0)?.line.name).toBe('Молоко');
    for (const [word, part] of [
      ['сыр', 0],
      ['хлеб', 1],
      ['2 шт', 1],
      ['соль', 2],
    ] as const) {
      expect(at(word).part).toBe(part);
    }
    expect(importLineAt(text, text.indexOf('чай') - 1)).toBeNull();
    expect(importLineAt('', 0)).toBeNull();
    expect(importLineAt('12\nмолоко', 1)).toBeNull();
    // Before the first letter of a part the caret is still behind the one before it.
    const indented = '  - сыр, хлеб';
    expect(importLineAt(indented, indented.indexOf('хлеб'))?.part).toBe(0);
    expect(importLineAt(indented, indented.indexOf('хлеб') + 1)?.part).toBe(1);
  });
});

describe('cuts of meat (AGE-2096, FR-5)', () => {
  it('names the animals as the catalogue does', () => {
    for (const { names } of ANIMALS) {
      expect(localizedName({ name: names.ru, nameEn: names.en }, 'es')).toBe(names.es);
    }
  });

  it.each([
    ['свиная шея 600 г', 'Свинина', 'шея, 600 г', ['Свинина', 'Pork', 'Шея', 'Neck']],
    ['Pork neck 600 g', 'Pork', 'neck, 600 g', ['Свинина', 'Pork', 'Шея', 'Neck']],
    ['600 g de cuello de cerdo', 'Cerdo', '600 g, cuello', ['Cerdo', 'Cuello']],
    ['Говяжья вырезка 1 кг', 'Говядина', 'вырезка, 1 кг', ['Говяжья вырезка']],
    ['Lamb leg', 'Lamb', 'leg', ['Lamb', 'Leg']],
    ['cuello de res 600 g', 'Carne de res', 'cuello, 600 g', ['Carne de res', 'Cuello']],
    ['cuello de carne de res 600 g', 'Carne de res', 'cuello, 600 g', ['Res', 'Cuello']],
    ['Carne de res cuello 600 g', 'Carne de res', 'cuello, 600 g', ['Res', 'Cuello']],
    ['paleta de ternera 1 kg', 'Carne de res', 'paleta, 1 kg', ['Ternera', 'Paleta']],
  ])('"%s": the note keeps the cut only beside the animal itself', (text, animal, note, whole) => {
    const line = parseImportLine(text);
    expect(Object.values(line.cut!.animal)).toContain(animal);
    expect(noteFor(line, line.note, [animal])).toBe(note);
    expect(noteFor(line, line.note, whole)).toBe(line.note);
  });

  it('details of a cut stay in the note beside its own card too', () => {
    const line = parseImportLine('Свиная шея без кости 1 кг');
    expect(noteFor(line, line.note, ['Свинина'])).toBe('шея без кости, 1 кг');
    expect(noteFor(line, line.note, ['Свинина', 'Шея'])).toBe('без кости, 1 кг');
    // The AI may have added something to the note of the line.
    expect(noteFor(line, '1 кг, охлаждённая', ['Свинина'])).toBe(
      'шея без кости, 1 кг, охлаждённая'
    );
  });

  it.each([
    'Куриная печень',
    'Свиной фарш',
    'Свиная печень',
    'Куриная грудинка',
    'Свинина',
    'Шея',
    'Chicken liver',
    'Pork mince',
    'Turkey neck',
    'Pork and beef ribs',
    'Pork neck soup',
    'Carne molida de res',
    'Hígado de res',
    'Hígado de pollo',
    'Carne picada de cerdo',
  ])('"%s" is not one of them', (text) => {
    const line = parseImportLine(text);
    expect(line.cut).toBeUndefined();
    expect(noteFor(line, '1 кг', ['Свинина'])).toBe('1 кг');
  });
});

it.each([
  ['молоко 2 л, сыр 5OO г; хлеб', [false, true, false], 'Сыр 5OO г'],
  ['lO eggs, milk 1 l', [true, false], 'lO eggs'],
  ['leche 0,ЗЗ l, pan', [true, false], 'Leche 0,ЗЗ l'],
])('marks the part with the misread number in "%s"', (text, marks, name) => {
  const line = parseImportLine(text);
  expect(line.unclear).toBe(true);
  expect(line.parts.map(({ unclear }) => !!unclear)).toEqual(marks);
  const { name: read, note } = line.parts[marks.indexOf(true)];
  expect([read, note]).toEqual([name, undefined]);
});

it('does not take a very long line to pieces: it stays whole and marked', () => {
  const text = 'ст '.repeat(6_000);
  const started = performance.now();
  const lines = parseImportText(`молоко\n${text}`);
  const verdicts = readIngredients(lines);
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(lines[1]).toEqual({ text: text.trim(), name: text.trim(), unclear: true, parts: [] });
  expect(verdicts[1]).toEqual({ out: false, check: true });
});

it('reads a pasted text full of the longest lines in a bounded time', () => {
  const started = performance.now();
  readIngredients(parseImportText(`${'ст '.repeat(330)}\n`.repeat(20)));
  // About 0.2 s; the rest is for a busy machine.
  expect(performance.now() - started).toBeLessThan(5_000);
});

const PIECES = [
  ...[' ', '1 ', '1/', '1 - ', 'a, ', '1 ст. ', '- ', ', ', 'x ', '½ ', 'по 1 ', '1 2/', '5OO '],
  ...['(', '[', ')', '( ', '(1 ', '() ', '(1) ', '1 (a) ', 'по вкусу ', '1/2 '],
];
it('reads the longest line without a delay, whatever it repeats', () => {
  const started = performance.now();
  for (const piece of PIECES) {
    const text = `abc ${piece.repeat(2_000)}`.slice(0, 990) + ' $';
    readIngredients(parseImportText(text));
  }
  // One in brackets leaves a gap as long as itself.
  for (const text of [`abc 1 (${'a '.repeat(480)}) 2`, `1 (${' 1'.repeat(480)}) abc`]) {
    readIngredients(parseImportText(text));
  }
  // About 0.3 s; the rest is for a busy machine.
  expect(performance.now() - started).toBeLessThan(3_000);
});
