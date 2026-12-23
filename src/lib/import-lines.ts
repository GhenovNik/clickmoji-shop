import {
  ANIMALS,
  CUT_DETAILS,
  CUT_LINKS,
  CUTS,
  DEGREES,
  DETAIL_WORDS,
  DOUBTFUL_VERBS,
  ENERGY,
  INGREDIENT_HEADINGS,
  LABEL_START,
  MEAT,
  RUSSIAN_COMMAND,
  RUSSIAN_INFINITIVE,
  SERVINGS,
  STEP_HEADINGS,
  STEP_NUMBER,
  STEP_STARTS,
  STEP_VERBS,
  TIME_UNITS,
  YIELD_START,
} from '@/lib/import-words';
import { misreadNumbers, type MisreadNumber } from '@/lib/import-misread';
import { AMOUNT, splitProductNameAndNote } from '@/lib/product-name';
import { fold, productWords } from '@/lib/product-words';

// How a typed, pasted or recognized text is read (AGE-1979, FR-9; AGE-2096). The import route and
// the import window call the same functions, so both see the same lines, parts and notes. The word
// lists are in import-words.ts, the units of a quantity in product-name.ts.

/** The longest text one import may send; the route and the window use the same number. */
export const MAX_IMPORT_TEXT_CHARS = 2_000;
/** The longest text the window takes to pieces: a whole recipe page, most of which is left out. */
export const MAX_REVIEW_TEXT_CHARS = 20_000;
// The patterns below take longer than the length of a line. A line above this is not read at all:
// it keeps its text and is marked. A long list of ingredients in one line is still below it.
const MAX_READ_LINE_CHARS = 1_000;

/** A cut of pork, beef or lamb named by a line (AGE-2096, FR-5). */
export type ImportCut = {
  /** The animal and the cut together, as a catalogue may name them. */
  whole: string[];
  animal: { ru: string; en: string; es: string };
  /** The typed words without the animal ("neck without bone"), and without the cut ("without bone"). */
  words: string;
  details: string;
  /** Tells whether a word names this cut. */
  forms: RegExp;
};
export type ImportPart = {
  /** The text as typed. */
  text: string;
  /** The product words without a list marker and quantities; what is searched for. */
  name: string;
  note?: string;
  /** The quantity or a word may be misread: a person should compare it with the original. */
  unclear?: true;
  cut?: ImportCut;
};
export type ImportLine = ImportPart & {
  /** At least two parts when the line has separators; only candidates, never a decision. */
  parts: ImportPart[];
};

const LIST_MARKER = /^\s*(?:(?:[-–—*•·▪‣●○◦■□]|\d+[.)])\s+)?(?:\[[ xхXХ✓]?\]\s*)?/u;
// "Milk 2", "Milk x2", "Milk - 2", "Eggs 2–3": a bare count at the end, after at least one letter.
const TRAILING_COUNT = new RegExp(`^(.*?\\p{L}.*?)[\\s,]+(?:[-–—x×х*]\\s*)?(${AMOUNT})\\s*$`, 'iu');
// "2 eggs", "½ lemon", "3 x eggs"; not a time ("20 min") and not the first number of "3 in 1".
const LEADING_COUNT = new RegExp(
  `^(${AMOUNT})(?:\\s*[x×х]\\s+|\\s+|(?<=[¼-¾⅐-⅞]))(?!(?:${TIME_UNITS})(?!\\p{L})|\\p{L}{1,2}\\s+\\d)(?=.*\\p{L}{3})`,
  'iu'
);
// AC-10: the recognizer reads the "l" of "2 l" as a bar. It is the only thing ever corrected.
const BAR_FOR_L = new RegExp(`(${AMOUNT}\\s*)\\|(?![^\\s,;)])`, 'giu');
// "500 r", "2 1": a unit nobody uses, or a digit that may have been one. Kept as it is written.
const TRAILING_UNKNOWN = new RegExp(
  `^(.*?\\p{L}.*?)[\\s,]+(${AMOUNT}\\s*(?!(?:${TIME_UNITS})\\s*$)(?:[¦!\\]]|\\p{L}{1,2}|(?<=\\d\\s+)1))\\s*$`,
  'iu'
);
const LEADING_UNKNOWN = new RegExp(
  `^(${AMOUNT}\\s*(?:[¦!]|(?![xх])\\p{L}))\\s+(?=\\p{L}{3})`,
  'iu'
);
/** "21" may be "2 l"; it stays 21. */
const COUNT_LIKE_L = /^\d+1$/;
/** "Flour 00" and "coffee 3 in 1": the number is a part of the name. */
const isCount = (before: string, count: string) =>
  !/^0\d*$/.test(count) && !/[\d\uE000]\s*\p{L}{1,2}$/u.test(before);
const TO_TASTE =
  /[\s,(–—-]*(?<!\p{L})(по вкусу|по желанию|to taste|as needed|optional|al gusto|a gusto|opcional|cantidad necesaria|c\/n)(?!\p{L})\)?/iu;
// "2 cups of flour", "600 g de cuello": the word between a quantity and its product.
const QUANTITY_LINK = /^(?:of|del?)\s+/iu;
// A digit inside a word, or Cyrillic and Latin letters in one word.
const MISREAD_WORD = /\p{L}\d+\p{L}|(?=\p{L}*\p{Script=Latin})(?=\p{L}*\p{Script=Cyrillic})\p{L}+/u;
const EDGE_PUNCTUATION = /^[\s,;:.…+/–—-]+|[\s,;:.…+/–—-]+$/gu;
const HAS_LETTER = /\p{L}/u;
/** The words of a line are read without wide gaps, which would also make the patterns slow. */
const readable = (text: string) => text.replace(LIST_MARKER, '').replace(/\s+/g, ' ');

const withoutTaste = (value: string) => splitProductNameAndNote(value.replace(TO_TASTE, ' '));

/** Stands for a misread number while the rest of the line is read, so that no piece of it is taken. */
const HELD = '\uE000';

function readPart(typed: string): ImportPart {
  const text = typed.trim();
  if (text.length > MAX_READ_LINE_CHARS) return { text, name: text, unclear: true };
  const asTyped = readable(text);
  const misread = misreadNumbers(asTyped);
  const written = holdNumbers(asTyped, misread);
  const body = written.replace(BAR_FOR_L, '$1l');
  let unclear = body !== written || misread.length > 0;

  const { name: cleaned, note } = withoutTaste(body);
  let name = cleaned.replace(EDGE_PUNCTUATION, '');
  const notes = [note, body.match(TO_TASTE)?.[1]];

  const unknownFirst = name.match(LEADING_UNKNOWN);
  const first = unknownFirst ?? name.match(LEADING_COUNT);
  if (first && !/^0\d/.test(first[1])) {
    notes.unshift(first[1]);
    name = name.slice(first[0].length);
    unclear ||= !!unknownFirst;
  }
  const unknownLast = name.match(TRAILING_UNKNOWN);
  const last = unknownLast ?? name.match(TRAILING_COUNT);
  if (last && isCount(last[1], last[2])) {
    notes.splice(-1, 0, last[2]);
    name = last[1];
    unclear ||= !!unknownLast || COUNT_LIKE_L.test(last[2]);
  }

  if (!QUANTITY_LINK.test(body)) name = name.replace(QUANTITY_LINK, '');
  // What stood around a quantity that is now in the note: "butter - 50 g + for the tin".
  name = name
    .replace(/(?:\s+[-–—+/]){2,}(?=\s)/gu, '')
    .replace(/\s+(?=[,;])/gu, '')
    .replace(EDGE_PUNCTUATION, '');
  name = name.charAt(0).toLocaleUpperCase('ru') + name.slice(1);
  // A number from a bracket is in the note, every other one is still among the words.
  let joined = notes.filter(Boolean).join(', ');
  for (const { text: number } of misread) {
    if (name.includes(HELD)) name = name.replace(HELD, () => number);
    else joined = joined.replace(HELD, () => number);
  }
  unclear ||= MISREAD_WORD.test(name);
  const cut = cutOf(name, body);
  return {
    text,
    name: HAS_LETTER.test(name) ? name : text,
    ...(joined && { note: joined }),
    ...(unclear && { unclear: true as const }),
    ...(cut && { cut }),
  };
}

function holdNumbers(text: string, numbers: MisreadNumber[]): string {
  let held = '';
  let from = 0;
  for (const { start, end } of numbers) {
    held += text.slice(from, start) + HELD;
    from = end;
  }
  return held + text.slice(from);
}

/** The cut a name consists of; any word that is not about the cut makes it an ordinary name. */
function cutOf(name: string, body: string): ImportCut | undefined {
  // Spanish names the meat first: "cuello de carne de res" is "cuello de res".
  const words = name.replace(MEAT, '').match(/[\p{L}\p{N}-]+/gu) ?? [];
  // The name begins with a capital letter, the note goes on as it was typed.
  if (words[0] && !body.includes(words[0])) {
    words[0] = words[0].charAt(0).toLocaleLowerCase('ru') + words[0].slice(1);
  }
  const folded = words.map(fold);
  const find = <T extends { forms: RegExp }>(list: readonly T[]) =>
    folded.flatMap((word, index) =>
      list.filter(({ forms }) => forms.test(word)).map((found) => ({ found, index }))
    );
  const [animals, cuts] = [find(ANIMALS), find(CUTS)];
  if (animals.length !== 1 || cuts.length !== 1) return undefined;
  const [{ found: animal, index: animalAt }] = animals;
  const [{ found: cut, index: cutAt }] = cuts;
  const isLink = (index: number) => CUT_LINKS.test(folded[index] ?? '');
  const others = folded.filter((_, index) => index !== animalAt && index !== cutAt);
  if (others.some((word) => !CUT_LINKS.test(word) && !CUT_DETAILS.test(word))) return undefined;

  const left = (...without: number[]) => words.filter((_, index) => !without.includes(index));
  const link = isLink(animalAt - 1) ? animalAt - 1 : animalAt;
  const languages = ['ru', 'en', 'es'] as const;
  return {
    whole: languages.flatMap((language) =>
      cut.names[language].map((own) => `${animal.names[language]} ${own}`)
    ),
    animal: animal.names,
    words: left(animalAt, link).join(' '),
    details: left(animalAt, link, cutAt, isLink(cutAt - 1) ? cutAt - 1 : cutAt).join(' '),
    forms: cut.forms,
  };
}

/**
 * The note a line gets on a product with these names: the cut and its details stay in the note
 * unless the names say them. The window shows it and the route writes it.
 */
export function noteFor(
  { cut }: Pick<ImportPart, 'cut'>,
  note: string | undefined,
  names: ReadonlyArray<string | null | undefined>
): string | undefined {
  if (!cut) return note;
  const named = new Set(names.flatMap((name) => productWords(name ?? '')));
  const own = [...named].some((word) => cut.forms.test(word)) ? cut.details : cut.words;
  if (!own || productWords(own).every((word) => named.has(word))) return note;
  // A note that has been through here once already begins with it.
  if (note === own || note?.startsWith(`${own}, `)) return note;
  return note ? `${own}, ${note}` : own;
}

// Splits on `;` and on a comma that is not between digits, outside brackets.
function splitBySeparators(text: string): string[] {
  const misread = misreadNumbers(text);
  const pieces: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const letter = text[index];
    if ('([{'.includes(letter)) depth += 1;
    else if (')]}'.includes(letter)) depth = Math.max(0, depth - 1);
    const separates =
      depth === 0 &&
      // A comma inside a misread number does not divide: a letter stands where a digit should.
      !misread.some(({ start: from, end }) => index >= from && index < end) &&
      (letter === ';' ||
        (letter === ',' &&
          !(/\d/.test(text[index - 1] ?? '') && /\d/.test(text[index + 1] ?? ''))));
    if (separates) {
      pieces.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return [...pieces, text.slice(start)].map((piece) => piece.trim()).filter(Boolean);
}

function namesProduct(piece: string): boolean {
  const text = readable(piece);
  return HAS_LETTER.test(withoutTaste(holdNumbers(text, misreadNumbers(text))).name);
}

/** One line as typed: "Kefir 1,5 l" stays one product, "milk, bread 2 pcs" also has two parts. */
export function parseImportLine(typed: string): ImportLine {
  const line = readPart(typed);
  if (line.text.length > MAX_READ_LINE_CHARS) return { ...line, parts: [] };
  const parts: string[] = [];
  for (const piece of splitBySeparators(line.text.replace(LIST_MARKER, ''))) {
    // "milk, 2 pcs": a piece without a name is a note of the piece before it.
    if (parts.length > 0 && !namesProduct(piece)) parts[parts.length - 1] += `, ${piece}`;
    else parts.push(piece);
  }
  return { ...line, parts: parts.length > 1 ? parts.map(readPart) : [] };
}

/** The lines of a text; a line without a letter (a divider, a page number) is not a product. */
export function parseImportText(text: string): ImportLine[] {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => HAS_LETTER.test(line))
    .map(parseImportLine);
}

/**
 * The place of the caret in a text: its line and, in a line with parts, the part under the caret.
 * Null when the line names no product.
 */
export function importLineAt(
  text: string,
  caret: number
): { start: number; end: number; line: ImportLine; part: number } | null {
  const start = text.lastIndexOf('\n', caret - 1) + 1;
  const next = text.indexOf('\n', caret);
  const end = next === -1 ? text.length : next;
  const typed = text.slice(start, end);
  if (!HAS_LETTER.test(typed)) return null;
  const line = parseImportLine(typed);
  const before = parseImportLine(text.slice(start, caret)).parts.length;
  return { start, end, line, part: Math.min(Math.max(before, 1), line.parts.length || 1) - 1 };
}

const HEADINGS = [
  ...INGREDIENT_HEADINGS.map((phrase) => ({ phrase, section: 'ingredients' as const })),
  ...STEP_HEADINGS.map((phrase) => ({ phrase, section: 'steps' as const })),
];

/** Letters to change, add or drop to make one phrase of the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(
        Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      );
    }
    row = next;
  }
  return row[b.length];
}

/** "Ingredients (for 4):", "lngredients for the cake"; `content` follows the colon. */
function headingOf(folded: string) {
  const [head, ...tail] = folded.replace(/\([^)]*\)/g, ' ').split(':');
  const phrase = head
    .replace(new RegExp(`(?:на|for|para)?\\s*${AMOUNT}\\s*(?:${SERVINGS})(?!\\p{L}).*`, 'u'), ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s(?:для|for|para)\s.*$/u, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const found = HEADINGS.find(({ phrase: known }) => {
    const misread = known.length < 6 ? 0 : known.length < 10 ? 1 : 2;
    return Math.abs(phrase.length - known.length) <= misread && distance(phrase, known) <= misread;
  });
  return found && { section: found.section, content: HAS_LETTER.test(tail.join(' ')) };
}

const DETAIL = new RegExp(
  `${AMOUNT}\\s*(?:${TIME_UNITS}|${DEGREES}|${SERVINGS}|${ENERGY})(?!\\p{L})`,
  'giu'
);
const TIME_OR_HEAT = new RegExp(`${AMOUNT}\\s*(?:${TIME_UNITS}|${DEGREES})(?!\\p{L})`, 'iu');
const SERVINGS_WORD = new RegExp(`^(?:${SERVINGS})$`, 'u');

/** Only a time, a temperature or a number of servings, with nothing that could be a product. */
function isDetail(folded: string): boolean {
  if (YIELD_START.test(folded) || LABEL_START.test(folded)) return true;
  const rest = folded.replace(DETAIL, ' ');
  const words = rest.match(/\p{L}+/gu) ?? [];
  if (!words.every((word) => DETAIL_WORDS.has(word) || SERVINGS_WORD.test(word))) return false;
  return rest !== folded || (/\d/.test(folded) && words.some((word) => word.length > 2));
}

const STARTS_WITH_AMOUNT = new RegExp(
  `^${AMOUNT}(?!\\s*(?:${TIME_UNITS}|${DEGREES})(?!\\p{L}))`,
  'iu'
);
// "… 200 g", "… 2 tbsp.", "… 3 eggs": an amount with one word after it at most.
const ENDS_WITH_AMOUNT = new RegExp(
  `(?:^|\\s)${AMOUNT}\\s*(?!(?:${TIME_UNITS}|${DEGREES})(?!\\p{L}))\\p{L}*\\.?(?:\\s*л\\.?)?[\\s.)]*$`,
  'iu'
);

type Line = { text: string; folded: string; words: string[]; measured: boolean; list: boolean };

function describe(line: ImportLine): Line {
  if (line.text.length > MAX_READ_LINE_CHARS) {
    return { text: line.text, folded: '', words: [], measured: false, list: false };
  }
  const text = readable(line.text);
  const folded = fold(text);
  return {
    text,
    folded,
    words: folded.match(/\p{L}+/gu) ?? [],
    measured:
      misreadNumbers(text).some(({ unit }) => unit) ||
      STARTS_WITH_AMOUNT.test(text) ||
      ENDS_WITH_AMOUNT.test(text) ||
      TO_TASTE.test(text) ||
      (!!line.note && !/\d/.test(text) && !text.includes('(')),
    // "Salt, pepper, bay leaf": short names between separators, however long the line is.
    list: line.parts.length > 1 && line.parts.every(({ name }) => name.split(/\s+/).length <= 3),
  };
}

/** Whether a line has the shape of a cooking step. */
function stepShape({ text, folded, words, measured, list }: Line): 'yes' | 'maybe' | 'no' {
  const [first = ''] = words;
  if (STEP_NUMBER.test(folded) || words.some((word) => RUSSIAN_COMMAND.test(word))) return 'yes';
  if (STEP_VERBS.has(first) || RUSSIAN_INFINITIVE.test(first)) return 'yes';
  const starts = STEP_STARTS.has(first) || words.some((word) => RUSSIAN_INFINITIVE.test(word));
  if (starts) return words.length >= 4 && !measured ? 'yes' : 'maybe';
  // "Brown the meat", "Cream the butter": an article after the first word.
  if (/^\p{L}+\s+the\s/u.test(folded) && !measured) return 'yes';
  if (DOUBTFUL_VERBS.has(first) && !measured) return words.length >= 5 ? 'yes' : 'maybe';
  if (measured || list) return 'no';
  if (/\p{L}{3,}[.!?]\s+\p{Lu}/u.test(text)) return 'yes';
  if (words.length >= 5 && /[.!?…]\s*$/u.test(text)) return 'yes';
  return words.length >= 9 ? 'maybe' : 'no';
}

/** What "Ingredients only" does with a line. `check`: it stays, but the rules are not sure. */
export type IngredientVerdict = { out: boolean; check: boolean };

/**
 * Finds the ingredients of a recipe (AGE-2096, FR-3): headings, steps, times, temperatures and
 * servings are out. When in doubt a line stays in and is marked. Looks at all lines together,
 * because a heading decides about the lines under it.
 */
export function readIngredients(lines: ImportLine[]): IngredientVerdict[] {
  const seen = lines.map(describe);
  const verdicts: IngredientVerdict[] = [];
  let section: 'ingredients' | 'steps' | null = null;
  let ingredientsAt = -1;
  seen.forEach((line, index) => {
    const verdict = (result: 'in' | 'check' | 'out') =>
      verdicts.push({ out: result === 'out', check: result === 'check' });
    const { text, folded, words, measured } = line;
    // Too long to be read: more likely a paragraph of the steps, but nobody has looked.
    if (text.length > MAX_READ_LINE_CHARS) return verdict(section === 'steps' ? 'out' : 'check');
    const heading = headingOf(folded);
    if (heading) {
      section = heading.section;
      if (section === 'ingredients' && ingredientsAt < 0) ingredientsAt = index;
      return verdict(heading.content && section === 'ingredients' ? 'check' : 'out');
    }
    const subheading =
      !measured &&
      (/:\s*$/.test(text) || (/^(?:для|for|para)\s/u.test(folded) && words.length <= 3));
    if (subheading || isDetail(folded)) return verdict('out');

    const step = stepShape(line);
    if (section === 'steps') {
      // A short measured line of its own may be an ingredient; a wrapped piece of a step is not.
      const above = seen[index - 1]?.text ?? '';
      const own = verdicts[index - 1] && (!!headingOf(fold(above)) || /[.!?:;]\s*$/.test(above));
      const like = own || verdicts[index - 1]?.check;
      return verdict(like && step === 'no' && measured && words.length <= 4 ? 'check' : 'out');
    }
    if (step === 'yes') return verdict('out');
    return verdict(step === 'maybe' || TIME_OR_HEAT.test(folded) ? 'check' : 'in');
  });

  // The title. With a heading over the ingredients it is the only plain line above it; without one
  // it may also be the first thing to buy.
  const plain = (index: number) => !verdicts[index].out && !seen[index].measured;
  const above = [...verdicts.keys()].filter(
    (index) => index < ingredientsAt && !verdicts[index].out
  );
  if (above.length === 1 && plain(above[0])) verdicts[above[0]] = { out: true, check: false };
  else for (const index of above) verdicts[index].check = true;
  if (ingredientsAt < 0 && lines.length > 2 && plain(0) && !seen[0].list) {
    const others = [...verdicts.keys()].slice(1).filter((index) => !verdicts[index].out);
    const measured = others.filter((index) => seen[index].measured).length;
    const recipe = others.length + 1 < lines.length;
    if (measured > 0 && (recipe || measured === others.length)) verdicts[0].check = true;
  }
  return verdicts;
}
