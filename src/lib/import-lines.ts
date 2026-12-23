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
  MEAT_LINKS,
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
import { misreadNumbers } from '@/lib/import-misread';
import { AMOUNT, bracketRanges, quantityRanges, type TextRange } from '@/lib/product-name';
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
};
/** What the name of a line says and a card may not say: it goes to the note beside such a card. */
type Left = {
  /** The line as it was read; everything else here is a range of it. */
  line: string;
  notes: TextRange[];
  /** Quantities that are still among the words, the misread ones included. */
  numbers: TextRange[];
  cut?: CutWords;
};
type CutWords = {
  /** The words with the links that go with them: "de cerdo", "neck", "without bone". */
  words: Array<TextRange & { role: 'animal' | 'cut' | 'detail' }>;
  /** These tell whether a word of a card names the same animal or the same cut. */
  animal: RegExp;
  cut: RegExp;
};
export type ImportPart = {
  /** The text as typed. */
  text: string;
  /** The product words without a list marker and quantities; what is searched for. */
  name: string;
  note?: string;
  /** The quantity or a word may be misread: a person should compare it with the original. */
  unclear?: true;
  /** Set when the line may take a card of the animal without a person. */
  cut?: ImportCut;
  left?: Left;
};
export type ImportLine = ImportPart & {
  /** At least two parts when the line has separators; only candidates, never a decision. */
  parts: ImportPart[];
};

const LIST_MARKER = /^\s*(?:(?:[-–—*•·▪‣●○◦■□]|\d+[.)])\s+)?(?:\[[ xхXХ✓]?\]\s*)?/u;
// "Milk 2", "Milk x2", "Milk - 2", "Eggs 2–3": a bare count at the end, after at least one letter.
const TRAILING_COUNT = new RegExp(
  `^(.*?\\p{L}.*?)[\\s,;([{]+(?:[-–—x×х*]\\s*)?(${AMOUNT})\\s*$`,
  'iu'
);
// "2 eggs", "½ lemon", "3 x eggs"; not a time ("20 min") and not the first number of "3 in 1".
const LEADING_COUNT = new RegExp(
  `^(${AMOUNT})(?:\\s*[x×х]\\s+|\\s+|(?<=[¼-¾⅐-⅞]))(?!(?:${TIME_UNITS})(?!\\p{L})|\\p{L}{1,2}\\s+\\d)(?=.*\\p{L}{3})`,
  'iu'
);
// AC-10: the recognizer reads the "l" of "2 l" as a bar. It is the only thing ever corrected.
const BAR_FOR_L = new RegExp(`(${AMOUNT}\\s*)\\|(?![^\\s,;)])`, 'giu');
// "500 r", "2 1": a unit nobody uses, or a digit that may have been one. Kept as it is written.
const TRAILING_UNKNOWN = new RegExp(
  `^(.*?\\p{L}.*?)[\\s,;([{]+(${AMOUNT}\\s*(?!(?:${TIME_UNITS})\\s*$)(?:[¦!\\]]|\\p{L}{1,2}|(?<=\\d\\s+)1))\\s*$`,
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
  /(?<!\p{L})(?:по вкусу|по желанию|to taste|as needed|optional|al gusto|a gusto|opcional|cantidad necesaria|c\/n)(?!\p{L})/iu;
const EVERY_TO_TASTE = new RegExp(TO_TASTE, 'giu');
// "2 cups of flour", "600 g de cuello": the word between a quantity and its product.
const QUANTITY_LINK = /^(?:of|del?)\s+/iu;
// A digit inside a word, or Cyrillic and Latin letters in one word.
const MISREAD_WORD = /\p{L}\d+\p{L}|(?=\p{L}*\p{Script=Latin})(?=\p{L}*\p{Script=Cyrillic})\p{L}+/u;
const HAS_LETTER = /\p{L}/u;
/** The words of a line are read without wide gaps, which would also make the patterns slow. */
const readable = (text: string) => text.replace(LIST_MARKER, '').replace(/\s+/g, ' ');

// A line is read once. Every piece of it (a quantity, a bracket, "to taste", a misread number, a link)
// is a range of the line, and the name and the note are put together from ranges in the order they
// were written. The patterns look at a mask: a copy of the same length in which the pieces that are
// already known are covered. A covered piece is never looked for or put back; its text comes from
// the line by its range.
/** Covers a misread number: it stays in the name, but no pattern may take a piece of it. */
const HELD = '\uE000';
/** Covers what no longer belongs to the name. */
const TAKEN = '\uE001';

const cover = (mask: string, ranges: TextRange[], sign: string) => {
  let covered = '';
  let from = 0;
  for (const { start, end } of ranges) {
    covered += mask.slice(from, start) + sign.repeat(end - start);
    from = end;
  }
  return covered + mask.slice(from);
};
/** The range without the letters of `edge` at its ends. */
const within = (text: string, { start, end }: TextRange, edge: string): TextRange => {
  while (start < end && edge.includes(text[start])) start += 1;
  while (end > start && edge.includes(text[end - 1])) end -= 1;
  return { start, end };
};
const NAME_EDGE = ` ,;:.…+/–—-([{})${TAKEN}`;
const SEAM = ' ,;+/–—-';

type Pieces = {
  /** The line; only `|` after a number has become "l", in its place. */
  line: string;
  mask: string;
  misread: TextRange[];
  corrected: boolean;
  /** What goes to the note, in the order it was found; a bracket without its signs. */
  notes: TextRange[];
};

/** Finds the pieces that can be told without the words of the name. */
function piecesOf(typed: string): Pieces {
  const misread = misreadNumbers(typed);
  const held = cover(typed, misread, HELD);
  // One letter for one sign, so every range stays where it is.
  const read = held.replace(BAR_FOR_L, '$1l');
  let line = typed;
  for (let at = read.indexOf('l'); at >= 0; at = read.indexOf('l', at + 1)) {
    if (held[at] !== 'l') line = `${line.slice(0, at)}l${line.slice(at + 1)}`;
  }

  // Brackets leave a gap: "1 (400 g) can" is one can. One that is not closed is only a
  // sign, and stays one: a long row of spaces would make the patterns slow.
  const brackets = bracketRanges(read);
  let mask = cover(read, brackets, ' ');
  const tastes = [...mask.matchAll(EVERY_TO_TASTE)].map(({ index, 0: phrase }) => ({
    start: index,
    end: index + phrase.length,
  }));
  mask = cover(mask, tastes, TAKEN);
  const quantities = quantityRanges(mask);
  mask = cover(
    mask,
    quantities.map(({ start, stop }) => ({ start, end: stop })),
    TAKEN
  );
  const outside = brackets.filter(
    ({ start }) => !quantities.some((quantity) => start >= quantity.start && start < quantity.end)
  );
  mask = cover(mask, outside, TAKEN);
  const inside = outside.map(({ start, end }) => ({ start: start + 1, end: end - 1 }));
  return {
    line,
    mask,
    misread,
    corrected: line !== typed,
    notes: [...tastes, ...quantities, ...inside],
  };
}

/** The pieces of a range that nothing has taken, joined with the punctuation that stood there. */
function nameOf(line: string, mask: string, { start, end }: TextRange): string {
  let name = '';
  let between = '';
  for (const { index, 0: rest } of mask.slice(start, end).matchAll(/[^\uE001]+/gu)) {
    const from = start + index;
    const to = from + rest.length;
    const words = within(line, { start: from, end: to }, SEAM);
    between += line.slice(from, words.start);
    if (words.start === words.end) continue;
    if (name) {
      // "butter - 50 g + for the tin": what stood on both sides of a piece belonged to it.
      const signs = between.replaceAll(' ', '');
      const comma = signs.match(/[,;]/)?.[0];
      name += comma ? `${comma} ` : signs.length === 1 ? ` ${signs} ` : ' ';
    }
    name += line.slice(words.start, words.end);
    between = line.slice(words.end, to);
  }
  return name.replace(/\s+(?=[,;])/gu, '');
}

/** Ranges of a line in their order; the ones in `run` that follow each other are one phrase. */
function noteOf(line: string, notes: TextRange[], run: TextRange[] = []): string {
  const all = [
    ...notes.map((range) => ({ ...range, own: false })),
    ...run.map((range) => ({ ...range, own: true })),
  ];
  const groups: string[] = [];
  let phrase = false;
  for (const { start, end, own } of all.sort((a, b) => a.start - b.start)) {
    const text = line.slice(start, end).trim();
    if (!text) continue;
    if (own && phrase) groups[groups.length - 1] += ` ${text}`;
    else groups.push(text);
    phrase = own;
  }
  return groups.join(', ');
}
// A quantity that no other rule has taken: "salt 1/2 (to taste) 1/2".
const STANDING_AMOUNT = new RegExp(
  `(?<=^|[\\s,;([{\uE000\uE001])(?:[x×х*]\\s*)?(${AMOUNT})`,
  'giu'
);
const FRACTION = /[/⁄¼-¾⅐-⅞]/u;
const ENDS_HERE = /^[\s,;+)}–—-]*(?:$|[\uE000\uE001])/u;
const UNKNOWN_UNIT = new RegExp(
  `^\\s*[¦!\\]]|^\\s+(?!(?:${TIME_UNITS})(?!\\p{L}))\\p{L}(?!\\p{L}|\\s+\\d)`,
  'iu'
);

/**
 * The quantities among the words of a name. A number before a word ("coffee 3 in 1", "7 Up",
 * "noodles 5 minutes") is a part of the name, and so is one in a word ("B12", "WD-40", "7up").
 */
function amountsIn(mask: string, { start, end }: TextRange): TextRange[] {
  const name = mask.slice(start, end);
  return [...name.matchAll(STANDING_AMOUNT)].flatMap(({ index, 0: whole, 1: amount }) => {
    const to = index + whole.length;
    const before = name.slice(0, index).trimEnd();
    const after = name.slice(to);
    if (!isCount(before, amount) || /^[\p{L}\d]/u.test(after)) return [];
    const unit = HAS_LETTER.test(before) ? (after.match(UNKNOWN_UNIT)?.[0].length ?? 0) : 0;
    const leads = !HAS_LETTER.test(before) && LEADING_COUNT.test(name.slice(index));
    if (!unit && !leads && !FRACTION.test(amount) && !ENDS_HERE.test(after)) return [];
    return [{ start: start + to - amount.length, end: start + to + unit }];
  });
}

function readPart(typed: string): ImportPart {
  const text = typed.trim();
  if (text.length > MAX_READ_LINE_CHARS) return { text, name: text, unclear: true };
  const { line, mask, misread, corrected, notes } = piecesOf(readable(text));
  let unclear = corrected || misread.length > 0;
  let name = within(mask, { start: 0, end: mask.length }, NAME_EDGE);

  const start = mask.slice(name.start, name.end);
  const unknownFirst = start.match(LEADING_UNKNOWN);
  const first = unknownFirst ?? start.match(LEADING_COUNT);
  if (first && !/^0\d/.test(first[1])) {
    notes.push({ start: name.start, end: name.start + first[1].length });
    name = { ...name, start: name.start + first[0].length };
    unclear ||= !!unknownFirst;
  }
  const rest = mask.slice(name.start, name.end);
  const unknownLast = rest.match(TRAILING_UNKNOWN);
  const last = unknownLast ?? rest.match(TRAILING_COUNT);
  if (last && isCount(last[1], last[2])) {
    notes.push({ start: name.end - last[2].length, end: name.end });
    name = { ...name, end: name.start + last[1].length };
    unclear ||= !!unknownLast || COUNT_LIKE_L.test(last[2]);
  }

  name = within(mask, name, NAME_EDGE);
  // Only behind a piece that went to the note.
  if (name.start > 0) {
    const link = mask.slice(name.start, name.end).match(QUANTITY_LINK)?.[0].length ?? 0;
    name = within(mask, { ...name, start: name.start + link }, NAME_EDGE);
  }
  const written = nameOf(line, mask, name);
  // A misread number at the beginning is not a word.
  const own =
    mask[name.start] === HELD
      ? written
      : written.charAt(0).toLocaleUpperCase('ru') + written.slice(1);
  const note = noteOf(line, notes);
  unclear ||= MISREAD_WORD.test(own);
  const amounts = amountsIn(mask, name);
  const numbers = [...misread.filter(({ start }) => mask[start] === HELD), ...amounts];
  const cut = cutOf(cover(mask, amounts, HELD), name);
  return {
    text,
    name: HAS_LETTER.test(own) ? own : text,
    ...(note && { note }),
    ...(unclear && { unclear: true as const }),
    // With a quantity among the words a person has to look at the line first.
    ...(cut && numbers.length === 0 && { cut: cut.card }),
    ...((cut || numbers.length > 0) && {
      left: { line, notes, numbers, ...(cut && { cut: cut.left }) },
    }),
  };
}

/** The cut a name consists of; any word that is not about the cut makes it an ordinary name. */
function cutOf(mask: string, name: TextRange): { card: ImportCut; left: CutWords } | undefined {
  const ranges = [...mask.slice(name.start, name.end).matchAll(/[\p{L}\p{N}-]+/gu)].map(
    ({ index, 0: word }) => ({
      start: name.start + index,
      end: name.start + index + word.length,
      word: fold(word),
    })
  );
  // Spanish names the meat first: "cuello de carne de res" is "cuello de res".
  const isMeat = (index: number) =>
    ranges[index]?.word === MEAT && MEAT_LINKS.test(ranges[index + 1]?.word ?? '');
  const words = ranges.filter((_, index) => !isMeat(index) && !isMeat(index - 1));
  const find = <T extends { forms: RegExp }>(list: readonly T[]) =>
    words.flatMap(({ word }, index) =>
      list.filter(({ forms }) => forms.test(word)).map((found) => ({ found, index }))
    );
  const [animals, cuts] = [find(ANIMALS), find(CUTS)];
  if (animals.length !== 1 || cuts.length !== 1) return undefined;
  const [{ found: animal, index: animalAt }] = animals;
  const [{ found: cut, index: cutAt }] = cuts;
  const isLink = (index: number) => CUT_LINKS.test(words[index]?.word ?? '');
  const others = words.filter((_, index) => index !== animalAt && index !== cutAt);
  if (others.some(({ word }) => !CUT_LINKS.test(word) && !CUT_DETAILS.test(word))) return undefined;

  const languages = ['ru', 'en', 'es'] as const;
  const roleOf = (index: number) =>
    index === animalAt || (index === animalAt - 1 && isLink(index))
      ? ('animal' as const)
      : index === cutAt || (index === cutAt - 1 && isLink(index))
        ? ('cut' as const)
        : ('detail' as const);
  const roles = new Map(words.map((range, index) => [range, roleOf(index)]));
  return {
    card: {
      whole: languages.flatMap((language) =>
        cut.names[language].map((own) => `${animal.names[language]} ${own}`)
      ),
      animal: animal.names,
    },
    left: {
      words: ranges.map((range) => ({
        start: range.start,
        end: range.end,
        role: roles.get(range) ?? 'animal',
      })),
      animal: animal.forms,
      cut: cut.forms,
    },
  };
}

/**
 * The note a line gets on a product with these names. What is left in the name of the line and is
 * not in theirs goes to the note in its place: the words of a cut and the quantities. Other words
 * do not. `note` is the note of the line, or that note with more behind it. The window shows the
 * result and the route writes it.
 */
export function noteFor(
  part: ImportPart,
  note: string | undefined,
  names: ReadonlyArray<string | null | undefined>
): string | undefined {
  if (!part.left) return note;
  const { line, notes, numbers, cut } = part.left;
  const named = names.map((name) => productWords(name ?? ''));
  const says = (forms: RegExp) => named.flat().some((word) => forms.test(word));
  const wordsOf = ({ start, end }: TextRange) => productWords(line.slice(start, end));

  const unnamed = numbers.filter((number) => {
    const own = ` ${wordsOf(number).join(' ')} `;
    return !named.some((words) => ` ${words.join(' ')} `.includes(own));
  });
  let phrase: TextRange[] = [];
  if (cut) {
    const said = { animal: says(cut.animal), cut: says(cut.cut), detail: false };
    phrase = cut.words.filter(({ role }) => !said[role]);
    while (phrase.length > 0 && CUT_LINKS.test(wordsOf(phrase[0]).join(' '))) phrase.shift();
    if (phrase.flatMap(wordsOf).every((word) => named.flat().includes(word))) phrase = [];
  }
  if (unnamed.length === 0 && phrase.length === 0) return note;
  if (note === part.note) return noteOf(line, [...notes, ...unnamed], phrase);
  const own = noteOf(line, unnamed, phrase);
  return note ? `${own}, ${note}` : own;
}

/** The pieces between `;`, and between commas that are not in a number, outside brackets. */
function separated(text: string, from: number): TextRange[] {
  const misread = misreadNumbers(text);
  const pieces: TextRange[] = [];
  let depth = 0;
  let start = from;
  for (let index = from; index <= text.length; index += 1) {
    const letter = text[index];
    if (letter && '([{'.includes(letter)) depth += 1;
    else if (letter && ')]}'.includes(letter)) depth = Math.max(0, depth - 1);
    const separates =
      index === text.length ||
      (depth === 0 &&
        // A comma inside a misread number does not divide: a letter stands where a digit should.
        !misread.some((number) => index >= number.start && index < number.end) &&
        (letter === ';' ||
          (letter === ',' &&
            !(/\d/.test(text[index - 1] ?? '') && /\d/.test(text[index + 1] ?? '')))));
    if (!separates) continue;
    const piece = text.slice(start, index).trimEnd();
    const gap = piece.length - piece.trimStart().length;
    if (piece) pieces.push({ start: start + gap, end: start + piece.length });
    start = index + 1;
  }
  return pieces;
}

const namesProduct = (piece: string) => HAS_LETTER.test(piecesOf(readable(piece)).mask);

/** The products a line may stand for, as ranges of it. */
function partRanges(text: string): TextRange[] {
  const parts: Array<TextRange & { named: boolean }> = [];
  for (const piece of separated(text, text.match(LIST_MARKER)?.[0].length ?? 0)) {
    const named = namesProduct(text.slice(piece.start, piece.end));
    const before = parts.at(-1);
    // "milk, 2 pcs" and "2 pcs, milk": a piece without a name is a note of its neighbour.
    if (before && !(named && before.named)) {
      before.end = piece.end;
      before.named ||= named;
    } else parts.push({ ...piece, named });
  }
  return parts;
}

/** One line as typed: "Kefir 1,5 l" stays one product, "milk, bread 2 pcs" also has two parts. */
export function parseImportLine(typed: string): ImportLine {
  const line = readPart(typed);
  if (line.text.length > MAX_READ_LINE_CHARS) return { ...line, parts: [] };
  const parts = partRanges(line.text);
  return {
    ...line,
    parts:
      parts.length > 1 ? parts.map(({ start, end }) => readPart(line.text.slice(start, end))) : [],
  };
}

const LINE_BREAK = /\r\n|\r|\n/;

/** The lines of a text; a line without a letter (a divider, a page number) is not a product. */
export function parseImportText(text: string): ImportLine[] {
  return text
    .split(LINE_BREAK)
    .filter((line) => HAS_LETTER.test(line))
    .map(parseImportLine);
}

// "180°", "1:20", "20′". The sign of a Spanish ordinal, often typed for degrees, counts as a letter.
const BARE_DETAIL = /\d\s*(?:[°º˚′'℃℉]|:\d{2}(?!\d))/u;
/** A temperature or a time without a word: the window shows it as left out, the route has no such line. */
export const isBareDetail = (line: string) =>
  BARE_DETAIL.test(line) && !HAS_LETTER.test(line.replaceAll('º', ' '));

/** The lines of a text the window shows, as typed: those of `parseImportText` and bare details. */
export function previewLines(text: string): string[] {
  return text
    .split(LINE_BREAK)
    .filter((line) => HAS_LETTER.test(line) || isBareDetail(line))
    .map((line) => line.trim());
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
  const at = caret - start - (typed.length - typed.trimStart().length);
  const part =
    line.parts.length > 0 ? partRanges(line.text).findLastIndex((range) => range.start < at) : 0;
  return { start, end, line, part: Math.max(part, 0) };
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
