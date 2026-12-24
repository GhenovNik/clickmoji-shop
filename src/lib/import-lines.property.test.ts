import { describe, expect, it } from 'vitest';
import catalogue from '@/i18n/catalog-es.json';
import { CONTROL, EARLIER, ONE_LANGUAGE } from '@/test/import-note-examples';
import { lostNumbers, rearranged } from '@/test/kept-numbers';
import { noteFor, parseImportLine, parseImportText, type ImportPart } from './import-lines';

// AGE-2096, FR-4: whatever a line consists of, its name and its note together hold every word and
// number of it exactly once, in the written order. Every combination below is tried; nothing is
// random. The differences from the text that are allowed are the ones `words` and `LINKS` name.

type Language = {
  names: string[];
  cut: { text: string; animal: string; own: string; meat: string };
  /** A quantity for before, after and inside the brackets, all of them different. */
  amounts: string[];
  taste: string[];
  misread: [string, string];
};
const languages: Record<string, Language> = {
  ru: {
    names: ['Молоко', 'соль морская'],
    cut: { text: 'свиная шея', animal: 'Свинина', own: 'шея', meat: 'Мясо' },
    amounts: ['1/2', '1 1/2 стакана', '2–3 шт', '1,5 л', '2 |'],
    taste: ['по вкусу', 'по желанию'],
    misread: ['5OO мл', '2OO мл'],
  },
  en: {
    names: ['Milk', 'sea salt'],
    cut: { text: 'pork neck', animal: 'Pork', own: 'neck', meat: 'Meat' },
    amounts: ['1/2', '1 1/2 cups', '2–3 pcs', '1.5 l', '2 |'],
    taste: ['to taste', 'optional'],
    misread: ['5OO ml', '2OO ml'],
  },
  es: {
    names: ['Leche', 'sal marina'],
    cut: { text: 'cuello de cerdo', animal: 'Cerdo', own: 'cuello', meat: 'Carne' },
    amounts: ['1/2', '1 1/2 tazas', '2–3 uds', '1,5 l', '2 |'],
    taste: ['al gusto', 'opcional'],
    misread: ['5OO ml', '2OO ml'],
  },
};

/** Allowed: another case, no list marker, other punctuation; a bar behind a number is not. */
const words = (text: string) =>
  text
    .replace(/^\s*(?:[-•]|\d+[.)])\s+/u, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+|\|/gu) ?? [];
/** Allowed: "of" between a quantity and its product, "de" between a cut and its animal. */
const LINKS = /^(?:of|del?)$/;
const kept = (text: string) => words(text).filter((word) => !LINKS.test(word));

const inOrder = (some: string[], all: string[]) => {
  let at = 0;
  for (const word of all) if (word === some[at]) at += 1;
  return at === some.length;
};
const balanced = (text: string) => {
  let depth = 0;
  for (const letter of text) {
    if (letter === '(') depth += 1;
    if (letter === ')') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
};

/** What is wrong with the way a line was read, or nothing. */
function wrong(source: string, name: string, note = ''): string[] {
  const all = kept(source);
  const [inName, inNote] = [kept(name), kept(note)];
  const problems = [];
  if ([...inName, ...inNote].sort().join(' ') !== [...all].sort().join(' ')) problems.push('words');
  if (!inOrder(inName, all) || !inOrder(inNote, all)) problems.push('order');
  if (balanced(source) && !balanced(name)) problems.push('brackets');
  return problems.map((problem) => `${problem}: "${source}" -> "${name}" | "${note}"`);
}
const wrongPart = (part: ImportPart) => wrong(part.text, part.name, part.note);

function* lines({ names, amounts, taste, misread }: Language, subjects = names) {
  const [first, second] = misread;
  const amount = ['', ...amounts, first, second];
  const inside = [
    '',
    ...amounts,
    ...taste,
    first,
    second,
    ...amounts.flatMap((one) => [`${one}, ${taste[0]}`, `${taste[0]}; ${one}`]),
    `${first}, ${taste[0]}`,
    `${first}, ${first}`,
  ].map((content) => content && `(${content})`);
  for (const name of subjects) {
    for (const before of amount) {
      for (const brackets of inside) {
        for (const after of amount) {
          for (const end of ['', taste[0], `${taste[0]}, ${taste[1]}`]) {
            yield [before, name, brackets, after, end];
          }
        }
      }
    }
  }
}
/** The same pieces in other places: brackets first or last, two pairs of them, taste before. */
const orders = [
  ([before, name, brackets, after, end]: string[]) => [before, name, brackets, after, end],
  ([before, name, brackets, after, end]: string[]) => [before, brackets, name, end, after],
  ([before, name, brackets, after, end]: string[]) => [end, name, after, brackets, before],
  ([before, name, brackets, after, end]: string[]) => [
    name,
    brackets,
    before,
    brackets,
    end,
    after,
  ],
];
const joined = (pieces: string[], separator = ' ') => pieces.filter(Boolean).join(separator);
const report = (problems: string[]) => ({ count: problems.length, first: problems.slice(0, 8) });
const nothing = { count: 0, first: [] };

describe.each(Object.entries(languages))('every combination of pieces in %s', (_code, language) => {
  it('keeps each word and number once, in order, with the brackets closed', () => {
    const problems: string[] = [];
    let tried = 0;
    for (const pieces of lines(language)) {
      for (const order of orders) {
        for (const separator of [' ', ' — ']) {
          const text = joined(order(pieces), separator);
          tried += 1;
          problems.push(...wrongPart(parseImportLine(text)));
        }
      }
    }
    expect(tried).toBeGreaterThan(10_000);
    expect(report(problems)).toEqual(nothing);
  }, 60_000);

  it('does so for every part of a line with several products, and drops no part', () => {
    const problems: string[] = [];
    const [other] = language.names;
    for (const pieces of lines(language, language.names.slice(1))) {
      for (const separator of [' ', ', ']) {
        const text = `- ${other} 7; ${joined(pieces, separator)}, ${other} ${language.misread[1]}`;
        const line = parseImportLine(text);
        // With a piece without a name every part has the whole line (stage 3, FR-1).
        const wrongNote = (part: ImportPart) =>
          part.shared ? (part.note === text.slice(2) ? [] : [`note: "${text}"`]) : wrongPart(part);
        problems.push(...wrongPart(line), ...line.parts.flatMap(wrongNote));
        const all = line.parts.map((part) => part.text).join(' ');
        if (words(all).join(' ') !== words(text).join(' ')) problems.push(`parts: "${text}"`);
      }
    }
    expect(report(problems)).toEqual(nothing);
  }, 60_000);

  // The note is all that is written beside a card, so with the name of the card it must hold the whole
  // line. The closed list of what it may leave out: the words the card says itself (`said`), LINKS.
  const beside = (text: string, line: ImportPart, said: string, card: string) => {
    const note = noteFor(line, [card]);
    const missing = kept(text);
    for (const word of kept(note ?? '')) {
      const at = missing.indexOf(word);
      if (at >= 0) missing.splice(at, 1);
    }
    const allowed = missing.length === 0 || missing.join(' ') === kept(said).join(' ');
    return allowed ? [] : [`"${text}" + ${card} -> "${note}"`];
  };

  it.each([' ', ' — '])(
    'does so for a cut of meat joined by "%s", and keeps all of it in the note beside a card',
    (separator) => {
      const problems: string[] = [];
      const { text: cut, animal, own, meat } = language.cut;
      // The card of the animal says it with another word of the same family.
      const [said] = cut.split(' ').filter((word) => word !== own && !LINKS.test(word));
      let tried = 0;
      for (const pieces of lines(language, [cut])) {
        for (const order of orders) {
          const text = joined(order(pieces), separator);
          const line = parseImportLine(text);
          tried += 1;
          problems.push(...wrongPart(line));
          problems.push(...beside(text, line, said, animal), ...beside(text, line, '', meat));
        }
      }
      expect(tried).toBe(16_896);
      expect(report(problems)).toEqual(nothing);
    },
    60_000
  );

  it('keeps every quantity in the note when a card gives the name', () => {
    const problems: string[] = [];
    for (const [name, pieces] of language.names.flatMap((name) =>
      [...lines(language, [name])].map((pieces) => [name, pieces] as const)
    )) {
      for (const order of orders) {
        for (const separator of [' ', ' — ']) {
          const text = joined(order(pieces), separator);
          problems.push(...beside(text, parseImportLine(text), name, name));
        }
      }
    }
    expect(report(problems)).toEqual(nothing);
  }, 60_000);
});

describe('the note beside a card', () => {
  it.each<[string, string, string | undefined]>([
    ['Свиная шея 6OO г', 'Свинина', 'шея, 6OO г'],
    ['Pork neck 5OO g', 'Pork', 'neck, 5OO g'],
    ['Cuello de cerdo 5OO g', 'Cerdo', 'Cuello, 5OO g'],
    ['Cuello de carne de res 5OO g', 'Carne de res', 'Cuello, 5OO g'],
    ['5OO г свиная шея без кости 2OO г', 'Свинина', '5OO г, шея без кости, 2OO г'],
    ['Cuello de carne de cerdo 5OO g', 'Cerdo', 'Cuello de carne de cerdo 5OO g'],
    ['Свиная шея 6OO г', 'Мясо', 'Свиная шея 6OO г'],
    ['Свиная шея 600 г', 'Шея', 'Свиная шея 600 г'],
    ['Свиная шея 600 г', 'Свинина копчёная', 'Свиная шея 600 г'],
    // Beside a name with a digit the note is the whole line, unless the line is the name.
    ['Молоко 5OO мл', 'Молоко 5OO мл', undefined],
    ['Молоко 5OO мл 5OO мл', 'Молоко 5OO мл', 'Молоко 5OO мл 5OO мл'],
    ['Milk 2 l', 'Milk 1 l', 'Milk 2 l'],
    ['Milk 2 |', 'Milk', '2 |'],
    ['Leche 21', 'Leche', '21'],
    ['Сливки 20% 200 мл', 'Сливки 20%', 'Сливки 20% 200 мл'],
    ['7 Up Zero 500 ml', '7 Up Zero', '7 Up Zero 500 ml'],
    // A box to tick is a list marker, and a picture is no word.
    ['☐ Молоко 2 л', 'Молоко', '2 л'],
    ['✓ Молоко 1', 'Молоко', '1'],
    ['🍎 Яблоки ❤️ 1 кг', 'Яблоки', '1 кг'],
    ['7 Up 7', '7 Up', '7 Up 7'],
    ['Молоко 3,2% 1 л', 'Молоко 3 2', 'Молоко 3,2% 1 л'],
    ['Milk 1,5 l', 'Milk 5,1 l', 'Milk 1,5 l'],
    ['Milk 1,5 l', 'Milk 1.5 l', 'Milk 1,5 l'],
    ['Milk 1/2', 'Milk 2/1', 'Milk 1/2'],
    ['Milk 2–3', 'Milk 3–2', 'Milk 2–3'],
    ['Milk 2 l 3 l', 'Milk 3 l 2 l', 'Milk 2 l 3 l'],
    ['Milk 2 l 2 l', 'Milk 2 l', 'Milk 2 l 2 l'],
    ['Milk 3.2', 'Milk 2.3', 'Milk 3.2'],
    ['MILK  2 L', 'milk 2 l', undefined],
    ['Milk 2–3 l', 'Milk 2', 'Milk 2–3 l'],
    ['Milk 1 1/2 l', 'Milk 1', 'Milk 1 1/2 l'],
    ['Milk 1 000 g', 'Milk 1', 'Milk 1 000 g'],
    ['Milk 2x500 ml', 'Milk 2', 'Milk 2x500 ml'],
    ['Milk 1 200 ml', 'Milk 1', 'Milk 1 200 ml'],
    ['1. Milk 1 200 ml', 'Milk 1', 'Milk 1 200 ml'],
    ['Milk 1 000 ml', 'Milk', '1 000 ml'],
    ['Milk 7 901 234 ml', 'Milk', '7 901 234 ml'],
    ['Formula 1 500 g', 'Formula 1', 'Formula 1 500 g'],
    ['Coffee 3 in 1 - 200 g', 'Coffee 3 in 1', 'Coffee 3 in 1 - 200 g'],
    ['7 Up', '7 Up', undefined],
    ['7 Up 500 ml', '7 Up', '7 Up 500 ml'],
    ['Omega 3', 'Omega 3', undefined],
    ['Diet 7 Up 2 l', 'Diet 7 Up', 'Diet 7 Up 2 l'],
    ['4 cheese pizza', 'Pizza 4 cheese', '4 cheese pizza'],
    // A name is recognized as a whole or not at all, by the words the search takes for the same.
    ['Картошка 2 кг', 'Картофель', '2 кг'],
    ['Морская соль 1 кг', 'Соль морская', '1 кг'],
    ['Молоко фермерское 1 л', 'Молоко', 'Молоко фермерское 1 л'],
    ['Молоко 1 л', 'Молоко фермерское', 'Молоко 1 л'],
    ['Молоко молоко 1 л', 'Молоко', 'Молоко молоко 1 л'],
    ['- [ ] Молоко 1 л', 'Кефир', 'Молоко 1 л'],
    ['2 шт', 'Молоко', '2 шт'],
    // A number the rules leave among the words counts as one of them, and so does a sign.
    ['Кофе 3 в 1', 'Кофе', 'Кофе 3 в 1'],
    ['Кофе 3 в 1 20 шт', 'Кофе 3 в 1', 'Кофе 3 в 1 20 шт'],
    ['Мука 00 (белая) 1 кг', 'Мука', 'Мука 00 (белая) 1 кг'],
    ['7up (лимон) 2 шт', '7up', '7up (лимон) 2 шт'],
    ['Витамин B12 (капли) 1 шт', 'Витамин', 'Витамин B12 (капли) 1 шт'],
    ['Salt 1/2 (to taste) 1/2', 'Salt', 'Salt 1/2 (to taste) 1/2'],
    ['Молоко 90 ₽ 1 л', 'Молоко', 'Молоко 90 ₽ 1 л'],
    ['Milk 5OO |', 'Milk', 'Milk 5OO |'],
    // The only words that may be missing: "x" before a count, "of" behind a quantity.
    ['Milk x 2', 'Milk', '2'],
    ['3 x eggs', 'Eggs', '3 x'],
    ['600 g of milk', 'Milk', '600 g'],
    ['(600 g) of milk', 'Milk', '(600 g) of milk'],
  ])('"%s" + %s', (text, card, note) => {
    expect(noteFor(parseImportLine(text), [card])).toBe(note);
  });

  it.each([...ONE_LANGUAGE, ...EARLIER, ...CONTROL])(
    'the examples of the reviews: "$text" beside $names',
    ({ text, names, note }) => {
      const written = noteFor(parseImportLine(text), [names.ru, names.en, names.es]) ?? null;
      expect(written).toBe(note);
    }
  );

  it('keeps a number that is in one name of the product and not in another', () => {
    const line = parseImportLine('Молоко 2 л');
    expect(noteFor(line, ['Молоко 2 л', 'Milk'])).toBe('Молоко 2 л');
    expect(noteFor(parseImportLine('Milk 1,5 l'), ['Milk 1,5 l', 'Milk 5,1 l'])).toBe('Milk 1,5 l');
    expect(noteFor(parseImportLine('Milk 2 l'), ['Milk 2 l', 'Milk'])).toBe('Milk 2 l');
  });

  it.each<[string, string[], string | undefined]>([
    ['Milk 2 l', ['Молоко 2 кг', 'Milk 2 l', 'Leche 2 g'], 'Milk 2 l'],
    ['Milk 2 l', ['Молоко 2 л', 'Milk 2 l', 'Leche 2 l'], 'Milk 2 l'],
    ['Milk 2 l', ['Молоко 2 l', 'Milk 2 l', 'Leche 2 l'], 'Milk 2 l'],
    ['7 Up', ['7 Up', '7 Up', '7 up'], undefined],
    ['KitKat 4', ['KitKat 4', 'KITKAT  4', 'KitKat 4'], undefined],
    // A repeat is accepted, a loss is not.
    ['Chocolate 70%', ['Шоколад 70%', 'Chocolate 70%', 'Chocolate amargo 70%'], 'Chocolate 70%'],
    ['Coffee 3 in 1', ['Кофе 3 в 1', 'Coffee 3 in 1', 'Café 3 en 1'], 'Coffee 3 in 1'],
  ])('"%s" needs no note only when each name is the line: %j', (text, names, note) => {
    expect(noteFor(parseImportLine(text), names)).toBe(note);
  });

  it('does not make a line with a misread number look for a card of the animal by itself', () => {
    expect(parseImportLine('Свиная шея 6OO г').cut).toBeUndefined();
    expect(parseImportLine('Свиная шея 600 г').cut).toBeDefined();
  });

  it('keeps all of it when the AI has added something to the note', () => {
    const line = parseImportLine('Свиная шея 6OO г (без кости)');
    expect(noteFor(line, ['Свинина'], 'без кости, охлаждённая')).toBe(
      'шея, 6OO г, без кости, охлаждённая'
    );
  });
});

describe('the addition of the AI', () => {
  it.each<[string, string, string | undefined, string]>([
    ['Молоко (5OO мл) 2OO мл', 'Молоко', '5OO мл, охлаждённая', '5OO мл, 2OO мл, охлаждённая'],
    ['(5OO г) свиная шея 2OO г', 'Свинина', '5OO г, охлаждённая', '5OO г, шея, 2OO г, охлаждённая'],
    ['Milk 2 l', 'Milk', '2 l', '2 l'],
    ['Milk 2 l', 'Milk', undefined, '2 l'],
    ['Milk 2 l', 'Milk', '1 l', '2 l, 1 l'],
    // Another number is not what the line says already.
    ['Milk 1,5 l', 'Milk', '5,1 l', '1,5 l, 5,1 l'],
    ['Milk 1,5 l', 'Milk', '1.5 l', '1,5 l, 1.5 l'],
    ['Milk 1,5 l', 'Milk', '5 l', '1,5 l, 5 l'],
    ['Milk 1/2', 'Milk', '1 2', '1/2, 1 2'],
    ['Milk 1 1/2 l', 'Milk', '1/2 l', '1 1/2 l, 1/2 l'],
    ['Milk 2–3 l', 'Milk', '3 l', '2–3 l, 3 l'],
    ['Milk 20%', 'Milk', '20', '20%, 20'],
    ['Milk 1,5 l (cold)', 'Milk', '1,5 L; cold', '1,5 l, cold'],
    // An older window sends the whole note back.
    ['Milk 1 200 ml', 'Milk 1', 'Milk 1 200 ml, cold', 'Milk 1 200 ml, cold'],
    ['1. Milk 1 200 ml', 'Milk 1', 'Milk 1 200 ml, cold', 'Milk 1 200 ml, cold'],
    ['Milk 1 200 ml', 'Milk 1', '1 200 ml', 'Milk 1 200 ml'],
  ])('stands behind the note of "%s"', (text, card, addition, note) => {
    expect(noteFor(parseImportLine(text), [card], addition)).toBe(note);
  });
});

describe('the numbers of a line are in every name of the card or in the note', () => {
  it.each<[string, string, string[], string[]]>([
    // A quantity is one piece: with its thousands, its signs and the word behind it.
    ['Milk 1 200 ml', '200 ml', ['Milk 1'], ['1 200 ml']],
    ['Milk 7 901 234 ml', '901 234 ml', ['Milk 7'], ['7 901 234 ml']],
    ['Milk 1 1/2 l', '1/2 l', ['Milk 1'], ['1 1/2 l']],
    ['Milk 2–3 l', '3 l', ['Milk 2'], ['2–3 l']],
    ['Milk 2 - 3 l', '3 l', ['Milk 2'], ['2 - 3 l']],
    ['Milk 2 l', '2', ['Milk'], ['2 l']],
    ['Milk 20%', '20', ['Milk'], ['20%']],
    // The same number is not the same quantity.
    ['Milk 2 l', '', ['Milk 2 l', 'Молоко 2 кг', 'Leche 2 g'], ['2 l']],
    ['Milk 2 l', '', ['Milk 2 l', 'Молоко'], ['2 l']],
    ['Milk 2 l', '2 kg', ['Milk'], ['2 l']],
    ['Milk 2 l', 'cold', ['Milk 2 l', 'Leche 2 l'], ['2 l']],
    ['Omega 3', '', ['Омега 3', 'Omega 3'], ['3']],
    // A piece of a quantity, or one in words, that only one language has.
    ['Milk about 2 l', '', ['Молоко 2 l', 'Milk about 2 l', 'Leche 2 l'], ['about 2 l']],
    ['Milk about 2 l', '2 l', ['Молоко 2 l', 'Milk about 2 l', 'Leche 2 l'], ['about 2 l']],
    ['Milk ~2 l', '', ['Молоко 2 l', 'Milk ~2 l', 'Leche 2 l'], ['~2 l']],
    ['Соль 2 ст л', '', ['Соль 2 ст л', 'Salt 2 ст', 'Sal 2 ст'], ['2 ст л']],
    ['Соль 2 ст л', '2 ст', ['Соль 2 ст л', 'Salt 2 ст', 'Sal 2 ст'], ['2 ст л']],
    ['Соль 2 ст. л.', '', ['Соль 2 ст. л.', 'Salt 2 ст.', 'Sal 2 ст.'], ['2 ст. л']],
    ['Milk half a cup', '', ['Молоко', 'Milk half a cup', 'Leche'], ['half a cup']],
    ['Pinch of salt', '', ['Соль', 'Pinch of salt', 'Sal'], ['pinch']],
    ['Молоко полстакана', '', ['Молоко полстакана', 'Milk', 'Leche'], ['полстакана']],
    ['Leche media taza', '', ['Молоко', 'Milk', 'Leche media taza'], ['media taza']],
    // Another order, other signs, a missing repeat.
    ['Milk 1,5 l', '', ['Milk 5,1 l'], ['1,5 l']],
    ['Milk 1,5 l', '1.5 l', ['Milk'], ['1,5 l']],
    ['Milk 1/2', '', ['Milk 2/1'], ['1/2']],
    ['Milk 2 l 3 l', '3 l, 2 l', ['Milk'], ['3 l']],
    ['Milk 2 l 2 l', '2 l', ['Milk'], ['2 l']],
    // Put together from the name and the note, though each piece is there.
    ['7 Up 500 ml', '500 ml', ['7 Up'], ['7 up']],
    // Nothing is lost.
    ['Milk 1 200 ml', 'Milk 1 200 ml', ['Milk 1'], []],
    ['Milk 1 020 ml', '1 020 ml', ['Milk'], []],
    ['Flour 0 500 g', '0, 500 g', ['Flour'], []],
    ['Milk 2 l', 'Milk 2 l', ['Milk 2 l', 'Молоко 2 кг'], []],
    ['7 Up', '', ['7 Up', '7 up'], []],
    ['7 Up', 'cold', ['7 Up', '7 up'], []],
    ['2 pork neck', '2, neck', ['Pork'], []],
  ])('the check itself: "%s" with the note "%s" on %j', (line, note, names, lost) => {
    expect(lostNumbers(line, note, names)).toEqual(lost);
  });

  const amounts = {
    ru: [
      '2 л',
      '1/2',
      '2–3',
      '1,5 л',
      '2 л 3 л',
      '1 1/2 л',
      '3.2',
      '20% 1 л',
      '5OO мл 2 л',
      '1 200 мл',
      '7 901 234 мл',
      'полстакана',
      'щепотка',
      'около 2 л',
      '2 ст л',
    ],
    en: [
      '2 l',
      '1/2',
      '2–3',
      '1.5 l',
      '2 l 3 l',
      '1 1/2 l',
      '3.2',
      '20% 1 l',
      '5OO ml 2 l',
      '1 200 ml',
      '7 901 234 ml',
      'half a cup',
      'pinch',
      'about 2 l',
      '~2 l',
    ],
    es: [
      '2 l',
      '1/2',
      '2–3',
      '1,5 l',
      '2 l 3 l',
      '1 1/2 l',
      '3.2',
      '20% 1 l',
      '5OO ml 2 l',
      '1 200 ml',
      '7 901 234 ml',
      'media taza',
      'pizca',
      'unos 2 l',
      '~2 l',
    ],
  };
  it.each(['ru', 'en', 'es'] as const)(
    'for the whole catalogue in %s',
    (language) => {
      const problems: string[] = [];
      let tried = 0;
      for (const own of catalogue) {
        const all = [own.ru, own.en, own.es];
        for (const amount of amounts[language]) {
          const cards = [
            all,
            all.map((name) => `${name} ${amount}`),
            all.map((name) => `${name} ${rearranged(amount)}`),
            all.map((name) => `${rearranged(amount)} ${name}`),
            all.map((name) => `${name} ${amount.match(/\d+/)?.[0]}`),
            ...all.map((_, only) =>
              all.map((name, at) => (at === only ? `${name} ${amount}` : name))
            ),
            // The number is the same in each language, the unit is not.
            all.map(
              (name, at) => `${name} ${amount.replace(/\p{L}+$/u, '')} ${['l', 'кг', 'g'][at]}`
            ),
            [`${own.ru} ${amount}`, `${own.en} ${amount.replace(/\p{L}+$/u, 'kg')}`, own.es],
          ];
          for (const typed of [`${own[language]} ${amount}`, `${amount} ${own[language]}`]) {
            const line = parseImportLine(typed);
            for (const names of cards) {
              tried += 1;
              const note = noteFor(line, names) ?? '';
              const lost = lostNumbers(typed, note, names);
              if (lost.length > 0) problems.push(`"${typed}" + ${names.join(' | ')} -> "${note}"`);
            }
          }
        }
      }
      expect(tried).toBe(catalogue.length * 15 * 2 * 10);
      expect(report(problems)).toEqual(nothing);
    },
    300_000
  );
});

describe('single lines', () => {
  it.each<[string, string, string | undefined, boolean]>([
    // The lines of the review of ec71abb.
    ['Соль (1/2, по вкусу)', 'Соль', '1/2, по вкусу', false],
    ['Молоко (5OO мл) 2OO мл', 'Молоко 2OO мл', '5OO мл', true],
    // Several brackets, one in another, not closed, not opened.
    ['Сыр (50%) твёрдый (200 г)', 'Сыр твёрдый', '50%, 200 г', false],
    ['Сыр (твёрдый (50%)) 200 г', 'Сыр', 'твёрдый (50%), 200 г', false],
    ['Соль (1/2, по вкусу', 'Соль', '1/2, по вкусу', false],
    ['Соль 1/2, по вкусу)', 'Соль', '1/2, по вкусу', false],
    ['1 (400 g) can tomatoes', 'Tomatoes', '1 (400 g) can', false],
    // Two phrases, and the same quantity twice.
    ['Соль по вкусу (по желанию)', 'Соль', 'по вкусу, по желанию', false],
    ['По вкусу соль, по вкусу', 'Соль', 'По вкусу, по вкусу', false],
    ['Milk 2 l (2 l)', 'Milk', '2 l, 2 l', false],
    ['Молоко 5OO мл (5OO мл) 5OO мл', 'Молоко 5OO мл 5OO мл', '5OO мл', true],
    // Punctuation around what went to the note.
    ['Соль, по вкусу, крупная', 'Соль, крупная', 'по вкусу', false],
    ['Молоко; 2', 'Молоко', '2', false],
    ['Milk (2 |) 1 |', 'Milk', '2 |, 1 |', true],
  ])('"%s"', (text, name, note, unclear) => {
    const line = parseImportLine(text);
    expect([line.name, line.note, !!line.unclear]).toEqual([name, note, unclear]);
  });

  it('a quantity before the only product of a line is not a product', () => {
    expect(parseImportLine('200 г, молоко')).toMatchObject({
      name: 'Молоко',
      note: '200 г',
      parts: [],
    });
  });

  it('a line of a temperature or a time without a letter is still no line of the import', () => {
    expect(parseImportText('180°\n1:20\n---\n12\nMilk').map(({ text }) => text)).toEqual(['Milk']);
  });
});
