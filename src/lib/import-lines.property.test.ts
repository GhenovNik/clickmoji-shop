import { describe, expect, it } from 'vitest';
import { noteFor, parseImportLine, parseImportText, type ImportPart } from './import-lines';

// AGE-2096, FR-4: whatever a line consists of, its name and its note together hold every word and
// number of it exactly once, in the written order. Every combination below is tried; nothing is
// random. The differences from the text that are allowed are the ones `words` and `LINKS` name.

type Language = {
  names: string[];
  cut: { text: string; animal: string };
  /** A quantity for before, after and inside the brackets, all of them different. */
  amounts: string[];
  taste: string[];
  misread: [string, string];
};
const languages: Record<string, Language> = {
  ru: {
    names: ['Молоко', 'соль морская'],
    cut: { text: 'свиная шея', animal: 'Свинина' },
    amounts: ['1/2', '1 1/2 стакана', '2–3 шт', '1,5 л', '2 |'],
    taste: ['по вкусу', 'по желанию'],
    misread: ['5OO мл', '2OO мл'],
  },
  en: {
    names: ['Milk', 'sea salt'],
    cut: { text: 'pork neck', animal: 'Pork' },
    amounts: ['1/2', '1 1/2 cups', '2–3 pcs', '1.5 l', '2 |'],
    taste: ['to taste', 'optional'],
    misread: ['5OO ml', '2OO ml'],
  },
  es: {
    names: ['Leche', 'sal marina'],
    cut: { text: 'cuello de cerdo', animal: 'Cerdo' },
    amounts: ['1/2', '1 1/2 tazas', '2–3 uds', '1,5 l', '2 |'],
    taste: ['al gusto', 'opcional'],
    misread: ['5OO ml', '2OO ml'],
  },
};

/** Allowed: another case, no list marker, `|` read as "l", other punctuation. */
const words = (text: string) =>
  text
    .replace(/^\s*(?:[-•]|\d+[.)])\s+/u, '')
    .replace(/(\d\s*)\|/gu, '$1l')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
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
        problems.push(...wrongPart(line), ...line.parts.flatMap(wrongPart));
        const all = line.parts.map((part) => part.text).join(' ');
        if (words(all).join(' ') !== words(text).join(' ')) problems.push(`parts: "${text}"`);
      }
    }
    expect(report(problems)).toEqual(nothing);
  }, 60_000);

  it('does so for a cut of meat, also when the note takes the cut over', () => {
    const problems: string[] = [];
    const { text: cut, animal } = language.cut;
    let cuts = 0;
    for (const pieces of lines(language, [cut])) {
      for (const order of orders) {
        const text = joined(order(pieces));
        const line = parseImportLine(text);
        problems.push(...wrongPart(line));
        if (!line.cut) continue;
        cuts += 1;
        // Without the animal, which the card names.
        const [, , ...rest] = [0, 0, ...words(cut)];
        const meat = rest.filter((word) => !LINKS.test(word));
        const own = meat.find((word) => ['шея', 'neck', 'cuello'].includes(word))!;
        const without = text.replace(cut, own);
        problems.push(...wrong(without, '', noteFor(line, line.note, [animal])));
      }
    }
    expect(cuts).toBeGreaterThan(1_000);
    expect(report(problems)).toEqual(nothing);
  }, 60_000);

  it('loses nothing of a misread number when a card gives the name', () => {
    const problems: string[] = [];
    const [name] = language.names;
    for (const pieces of lines(language, [name])) {
      const text = joined(pieces);
      const line = parseImportLine(text);
      const note = noteFor(line, line.note, [name]);
      problems.push(...wrong(text.replace(name, ''), '', note));
    }
    expect(report(problems)).toEqual(nothing);
  }, 60_000);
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
    ['Milk (2 |) 1 |', 'Milk', '2 l, 1 l', true],
  ])('"%s"', (text, name, note, unclear) => {
    const line = parseImportLine(text);
    expect([line.name, line.note, !!line.unclear]).toEqual([name, note, unclear]);
  });

  it('two misread numbers go to the note beside a card as two', () => {
    const line = parseImportLine('Молоко 5OO мл, 2OO мл');
    expect(noteFor(line, line.note, ['Молоко'])).toBe('5OO мл, 2OO мл');
    expect(noteFor(line, line.note, ['Молоко 5OO мл, 2OO мл'])).toBeUndefined();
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
