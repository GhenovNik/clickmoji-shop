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
import {
  AMOUNT,
  bracketRanges,
  ONE_NUMBER,
  quantityRanges,
  type TextRange,
} from '@/lib/product-name';
import { fold, productWords, wordKey } from '@/lib/product-words';

// How a typed, pasted or recognized text is read (AGE-1979, FR-9; AGE-2096). The import route and
// the import window call the same functions, so both see the same lines, parts and notes. The word
// lists are in import-words.ts, the units of a quantity in product-name.ts.

/** The longest text one import may send; the route and the window use the same number. */
export const MAX_IMPORT_TEXT_CHARS = 2_000;
/** The longest addition to the note of a line; the line itself is always kept whole. */
export const MAX_NOTE_ADDITION_CHARS = 500;
/** The longest text the window takes to pieces: a whole recipe page, most of which is left out. */
export const MAX_REVIEW_TEXT_CHARS = 20_000;
// The patterns below take longer than the length of a line. A line above this is not read at all:
// it keeps its text and is marked. A list of products in one line still has its parts, up to the
// length the route accepts.
const MAX_READ_LINE_CHARS = 1_000;

/** A cut of pork, beef or lamb named by a line (AGE-2096, FR-5). */
export type ImportCut = {
  /** The animal and the cut together, as a catalogue may name them. */
  whole: string[];
  animal: { ru: string; en: string; es: string };
};
/** How a line was read. Every range is a piece of `line`, and `noteFor` needs no other source. */
type Reading = {
  line: string;
  /** What the note holds whatever the name turns out to be: quantities, brackets, "to taste". */
  noted: TextRange[];
  /** What neither the name nor the note needs: "x" before a count, "of" behind a quantity. */
  dropped: TextRange[];
  cut?: ImportCut & { words: CutWord[] };
};
type CutWord = TextRange & { role: 'animal' | 'cut' | 'detail'; known: boolean };
export type ImportPart = {
  /** The text as typed. */
  text: string;
  /** What the person typed about the product, without a list marker: the longest note of `noteFor`. */
  whole: string;
  /** Nobody can tell which piece of the line is about this product: `whole` is the whole line. */
  shared?: true;
  /** The product words without a list marker and quantities; what is searched for. */
  name: string;
  note?: string;
  /** The quantity or a word may be misread: a person should compare it with the original. */
  unclear?: true;
  /** Set when the line may take a card of the animal without a person. */
  cut?: ImportCut;
  /**
   * Names to search for, with some of the quantities, the most of them first and `name` among them:
   * "7 Up Zero 500 ml", "7 Up Zero", "Up Zero". The note does not depend on them.
   */
  readings?: Array<{ name: string }>;
  /** Absent when the line is too long to be read. */
  read?: Reading;
};
export type ImportLine = ImportPart & {
  /** At least two parts when the line has separators; only candidates, never a decision. */
  parts: ImportPart[];
};

const BULLETS = '•·▪‣●○◦■□☐☑☒✓✔✅';
const CHECKBOX = /(?:\[[ xхXХ✓]?\]\s*)?/u.source;
const LIST_MARKER = new RegExp(`^\\s*(?:(?:[-–—*${BULLETS}]|\\d+[.)])\\s+)?${CHECKBOX}`, 'u');
// Inside a line "2." may be a quantity, so only a sign without a number is taken off there.
const SIGN_MARKER = new RegExp(`^(?:[-–—*${BULLETS}]\\s+)?${CHECKBOX}`, 'u');
const NUMBER_INSIDE = /^\d+[.)](?=\s)/u;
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
const ONLY_COUNT = new RegExp(`^${AMOUNT}$`, 'iu');
// AC-10: the recognizer reads the "l" of "2 l" as a bar. It stays a bar, and belongs to the number.
const BARRED = new RegExp(`${AMOUNT}\\s*\\|(?![^\\s,;)])`, 'giu');
/** "21" may be "2 l"; it stays 21. */
const COUNT_LIKE_L = /^\d+1$/;
/** "21 té": a word too short to say that the number is a count. */
const COUNT_BEFORE_SHORT = /^\d+1\s+\p{L}{1,2}$/u;
/** "Flour 00" and "coffee 3 in 1": the number is a part of the name. */
const isCount = (before: string, count: string) =>
  !/^0\d*$/.test(count) && !/[\d\uE000]\s*\p{L}{1,2}$/u.test(before);
// "Formula 1 500 g", "coffee 3 in 1 - 200 g", "2 x 7 Days": the pattern of a number reads two numbers
// as one, and one of them may belong to the name.
const NAME_BEFORE_TWO = /^(\d+)(?:\s+|\s*[-–—x×х*]\s*)(?=\d)/iu;
const TWO_BEFORE_NAME = /^(\d+\s*[x×х*])\s*(?=\d)/iu;
/** More quantities than this are those of a list, not of one name. */
const MAX_NAME_NUMBERS = 4;
const TO_TASTE =
  /(?<!\p{L})(?:по вкусу|по желанию|to taste|as needed|optional|al gusto|a gusto|opcional|cantidad necesaria|c\/n)(?!\p{L})/iu;
const EVERY_TO_TASTE = new RegExp(TO_TASTE, 'giu');
// "2 cups of flour", "600 g de cuello": the word between a quantity and its product.
const QUANTITY_LINK = /^(?:of|del?)\s+/iu;
// A digit inside a word, or Cyrillic and Latin letters in one word.
const MISREAD_WORD = /\p{L}\d+\p{L}|(?=\p{L}*\p{Script=Latin})(?=\p{L}*\p{Script=Cyrillic})\p{L}+/u;
/** "Neck of pork": the word between a cut and its animal. */
const LINK = /^(?:of|del?)$/iu;
const HAS_LETTER = /\p{L}/u;
// Numbers and multiplication signs (Latin or Cyrillic) and nothing else, with gaps between them: "4 x",
// "2–3 x", "x 4", a lone "x", "4 x 3 x 2". A sign may stand right behind a number and a small one right
// before it: "4x", "x4". Any other form may be a name: "X-100", "X/2", "X5", "4x4", "x86-64".
const TIMES = '[xX×\u0445\u0425]';
/** Stands for a number, so that a text of many numbers can be read in one way only. */
const NUMBER = '\uE002';
const NUMBERS = new RegExp(ONE_NUMBER, 'gu');
const NUMBER_OR_RANGE = `(?:[~≈] ?)?${NUMBER}(?: ?[-–—] ?${NUMBER})?`;
const TIMES_WORD = `(?:${NUMBER_OR_RANGE}${TIMES}?|${TIMES}|[x×\u0445](?:[~≈] ?)?${NUMBER})\\.?`;
const ONLY_TIMES = new RegExp(`^(?=.*${TIMES})${TIMES_WORD}(?:[ ,;]+${TIMES_WORD})*[ ,;]*$`, 'u');
/** "x 4" and "x4": behind a name `countsOf` reads all of it. */
const TIMES_COUNT = new RegExp(`^${TIMES} ?(${NUMBER_OR_RANGE})\\.?$`, 'u');
/** The words of a line are read without wide gaps, which would also make the patterns slow. */
const readable = (text: string) => text.replace(LIST_MARKER, '').replace(/\s+/g, ' ');
const numbersIn = (text: string) => text.replace(NUMBERS, NUMBER);
/** Without any list marker: "- - 4 x" is a count too. */
const LIST_MARKERS = new RegExp(`^(?:${LIST_MARKER.source.slice(1)})+`, 'u');
const timesOf = (text: string) => numbersIn(readable(text).replace(LIST_MARKERS, ''));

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

/** A quantity or a bare count, which may also be a part of the name. */
type Quantity = TextRange & {
  /** Behind the full stop of an abbreviation. */
  stop: number;
  /** What stands between it and the name and belongs to neither: "x" in "milk x2". */
  gap?: TextRange;
  /** The second of two numbers written as one; `ahead` when both stand before the name. */
  joined?: 'ahead' | 'behind';
  /** "3 in 1", "7 Up 2": by its look a part of the name; the catalogue may say otherwise. */
  own?: true;
  /** A piece of its own, "4 x 3" of "Milk, 4 x 3": no number of it is a part of the name. */
  apart?: true;
};
type Pieces = {
  mask: string;
  misread: TextRange[];
  /** A number has a bar behind it. */
  barred: boolean;
  quantities: Quantity[];
  /** What else goes to the note; a bracket without its signs. */
  notes: TextRange[];
};

/** Finds the pieces that can be told without the words of the name. */
function piecesOf(line: string): Pieces {
  const misread = misreadNumbers(line);
  const held = cover(line, misread, HELD);
  const matches = (text: string, pattern: RegExp) =>
    [...text.matchAll(pattern)].map(({ index, 0: found }) => ({
      start: index,
      end: index + found.length,
    }));

  // Brackets leave a gap: "1 (400 g) can" is one can. One that is not closed is only a
  // sign, and stays one: a long row of spaces would make the patterns slow.
  const brackets = bracketRanges(held);
  let mask = cover(held, brackets, ' ');
  const tastes = matches(mask, EVERY_TO_TASTE);
  mask = cover(mask, tastes, TAKEN);
  const bars = matches(mask, BARRED);
  mask = cover(mask, bars, TAKEN);
  const measured = quantityRanges(mask);
  mask = cover(
    mask,
    measured.map(({ start, stop }) => ({ start, end: stop })),
    TAKEN
  );
  // "Milk; 4 x", "Milk; 4 x 3 500 g": a piece of its own is a quantity. Not "x 500 g", where nothing
  // tells what the sign is.
  const left = line.replace(/[^]/g, (sign, at) => (mask[at] === TAKEN ? ' ' : sign));
  const isTimes = ({ start, end }: TextRange) => {
    const text = timesOf(left.slice(start, end));
    const isWhole = left.slice(start, end) === line.slice(start, end);
    return ONLY_TIMES.test(text) && (isWhole || text.includes(NUMBER));
  };
  // Beside it another piece without a word, "7" of "Milk, 7, x 4", does not go to the name either.
  const isBare = (piece: TextRange) => {
    const { start, end } = within(mask, piece, NAME_EDGE);
    return start < end && !HAS_LETTER.test(mask.slice(start, end));
  };
  const pieces = separated(line, 0);
  const times = pieces.some(isTimes)
    ? pieces.filter((piece) => isTimes(piece) || isBare(piece))
    : [];
  // Only the end of "Milk, x 4" is left to `countsOf`, when it takes the number for a count.
  const last = times.at(-1);
  if (last && TIMES_COUNT.test(numbersIn(line.slice(last.start, last.end)))) {
    const before = cover(mask, times, TAKEN).slice(0, last.start);
    const { start, end } = within(before, { start: 0, end: before.length }, NAME_EDGE);
    const name = before.slice(start, end);
    const count = line.slice(last.start, last.end).replace(/^[^\p{N}]+|\.$/gu, '');
    const behind = within(mask, { start: last.end, end: mask.length }, NAME_EDGE);
    if (behind.start === behind.end && HAS_LETTER.test(name) && isCount(name, count)) times.pop();
  }
  mask = cover(mask, times, TAKEN);
  const alone = ({ start }: TextRange) =>
    !times.some((piece) => start >= piece.start && start < piece.end);
  const quantities = [
    ...times.map((range) => ({ ...range, stop: range.end, apart: true as const })),
    ...bars.filter(alone).map((range) => ({ ...range, stop: range.end })),
    ...measured.filter(alone),
  ];
  const outside = brackets.filter(
    ({ start }) => !quantities.some((quantity) => start >= quantity.start && start < quantity.end)
  );
  mask = cover(mask, outside, TAKEN);
  const inside = outside.map(({ start, end }) => ({ start: start + 1, end: end - 1 }));
  return {
    mask,
    misread,
    barred: held.search(BARRED) >= 0,
    quantities,
    notes: [...tastes.filter(alone), ...inside],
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

/** A quantity as two, when it is made of two numbers and one of them may be a part of the name. */
function twoNumbers(line: string, quantity: Quantity, pattern: RegExp): Quantity[] {
  const { start, end } = quantity;
  const match = line.slice(start, end).match(pattern);
  if (!match) return [quantity];
  const headEnd = start + match[1].length;
  const next = start + match[0].length;
  const joined = pattern === TWO_BEFORE_NAME ? 'ahead' : 'behind';
  return [
    { ...quantity, end: headEnd, stop: headEnd },
    { ...quantity, start: next, gap: { start: headEnd, end: next }, joined },
  ];
}

/** The quantities of a line with the bare counts at its ends, in order. */
function countsOf(line: string, { mask, quantities }: Pieces) {
  const counts: Quantity[] = [];
  /** The first of two numbers may look like a part of the name when the second does not. */
  const add = (count: Quantity, before: string, bare: boolean) => {
    const [first, ...second] = HAS_LETTER.test(before)
      ? twoNumbers(line, count, NAME_BEFORE_TWO)
      : [count];
    const alone = bare || second.length > 0;
    const counted = !alone || isCount(before.trimEnd(), line.slice(first.start, first.end));
    counts.push({ ...first, ...(!counted && { own: true as const }) }, ...second);
    return counted;
  };
  for (const quantity of quantities) {
    if (quantity.apart) counts.push(quantity);
    else add(quantity, mask.slice(0, quantity.start), false);
  }

  let name = within(mask, { start: 0, end: mask.length }, NAME_EDGE);
  const first = mask.slice(name.start, name.end).match(LEADING_COUNT);
  let oneLikeL = COUNT_BEFORE_SHORT.test(mask.slice(name.start, name.end));
  if (first && !/^0\d/.test(first[1])) {
    oneLikeL = COUNT_LIKE_L.test(first[1]);
    // With the sign behind it: "3 x eggs".
    const end = name.start + first[0].trimEnd().length;
    counts.push(...twoNumbers(line, { start: name.start, end, stop: end }, TWO_BEFORE_NAME));
    name = { ...name, start: name.start + first[0].length };
  }
  const rest = mask.slice(name.start, name.end);
  // "7 Sticks 2": the words may all be a quantity.
  if (ONLY_COUNT.test(rest)) counts.push({ ...name, stop: name.end });
  const last = rest.match(TRAILING_COUNT);
  if (last) {
    const start = name.end - last[2].length;
    const gap = { start: name.start + last[1].length, end: start };
    const counted = add({ start, end: name.end, stop: name.end, gap }, last[1], true);
    oneLikeL ||= counted && COUNT_LIKE_L.test(last[2]);
  }
  return { mask, counts: counts.sort((a, b) => a.start - b.start), oneLikeL };
}

/** The name and the note of a line when these of its quantities belong to the name. */
function nameWith(line: string, pieces: Pieces, counts: Quantity[], kept: Quantity[]) {
  let { mask } = pieces;
  const quantities: TextRange[] = [];
  const dropped: TextRange[] = [];
  let before: Quantity | undefined;
  for (const count of counts) {
    if (kept.includes(count)) {
      mask =
        mask.slice(0, count.start) + line.slice(count.start, count.stop) + mask.slice(count.stop);
    } else {
      if (count.gap) dropped.push(count.gap);
      const start = count.gap?.start ?? count.start;
      mask = cover(mask, [{ start, end: count.stop }], TAKEN);
      if (count.joined && before && !kept.includes(before)) {
        quantities[quantities.length - 1] = { start: before.start, end: count.end };
      } else quantities.push({ start: count.start, end: count.end });
    }
    before = count;
  }

  let name = within(mask, { start: 0, end: mask.length }, NAME_EDGE);
  // Only behind a piece that went to the note.
  if (name.start > 0) {
    const link = mask.slice(name.start, name.end).match(QUANTITY_LINK)?.[0].length ?? 0;
    const linked = ({ end }: TextRange) =>
      end <= name.start && !/[\p{L}\p{N}]/u.test(line.slice(end, name.start));
    // Behind anything but a quantity the word may mean something, so the note must have it.
    if (quantities.some(linked)) dropped.push({ start: name.start, end: name.start + link });
    name = within(mask, { ...name, start: name.start + link }, NAME_EDGE);
  }
  const written = nameOf(line, mask, name);
  // A misread number at the beginning is not a word.
  const own =
    mask[name.start] === HELD
      ? written
      : written.charAt(0).toLocaleUpperCase('ru') + written.slice(1);
  const inName = pieces.misread.filter(({ start }) => mask[start] === HELD);
  return { mask, range: name, own, notes: [...pieces.notes, ...quantities], inName, dropped };
}

/** Which quantities may belong to the name: neighbours together, the most of them first. */
function keptIn(counts: Quantity[]): Quantity[][] {
  const own = counts.filter((count) => count.own);
  if (counts.length === 0 || counts.length > MAX_NAME_NUMBERS) return [own];
  const runs = counts.flatMap(({ joined }, from) =>
    // "Eggs 2–3" is no "Eggs 3".
    joined === 'behind'
      ? []
      : counts.slice(from).map((_, more) => counts.slice(from, from + more + 1))
  );
  const isOwn = (run: Quantity[]) =>
    run.length === own.length && run.every((count, at) => count === own[at]);
  const others = [...runs, []].filter((run) => !isOwn(run));
  return [own, ...others].sort((a, b) => b.length - a.length);
}

function readPart(typed: string, inside = false): ImportPart {
  const text = typed.trim();
  const whole = text.replace(inside ? SIGN_MARKER : LIST_MARKER, '');
  if (text.length > MAX_READ_LINE_CHARS) return { text, whole, name: text, unclear: true };
  const line = whole.replace(/\s+/g, ' ');
  const number = { start: 0, end: (inside && line.match(NUMBER_INSIDE)?.[0].length) || 0 };
  const found = piecesOf(cover(line, [number], TAKEN));
  const { mask: open, counts, oneLikeL } = countsOf(line, found);
  const pieces = { ...found, mask: open };
  const plain = counts.filter((count) => count.own);
  const { mask, range, own, notes, inName, dropped } = nameWith(line, pieces, counts, plain);
  /** With the number in front of the part: "2. 5 kg" of "2. 5 kg Sugar". */
  const numbered = (ranges: TextRange[]) => {
    if (number.end === 0) return ranges;
    const next = ranges.find(({ start }) => start === number.end + 1);
    return [{ ...number, end: next?.end ?? number.end }, ...ranges.filter((one) => one !== next)];
  };
  const readings = keptIn(counts)
    .map((kept) => ({ name: nameWith(line, pieces, counts, kept).own }))
    .filter((one) => HAS_LETTER.test(one.name));
  const note = noteOf(line, numbered(notes));
  const unclear = found.barred || found.misread.length > 0 || oneLikeL || MISREAD_WORD.test(own);
  const cut = cutOf(mask, range);
  // "4x4" of "4x4, 4 x 3" may be a name; the piece beside it is not.
  const code =
    found.quantities.some(({ apart }) => apart) &&
    nameOf(line, found.mask, { start: 0, end: line.length });
  return {
    text,
    whole,
    name: HAS_LETTER.test(own) ? own : code || text,
    ...(note && { note }),
    ...(unclear && { unclear: true as const }),
    // With a misread number among the words a person has to look at the line first.
    ...(cut && inName.length === 0 && { cut: { whole: cut.whole, animal: cut.animal } }),
    ...((readings.length > 1 || !HAS_LETTER.test(own)) && { readings }),
    read: { line, noted: numbered([...notes, ...inName]), dropped, ...(cut && { cut }) },
  };
}

/** The cut a name consists of; any word that is not about the cut makes it an ordinary name. */
function cutOf(mask: string, name: TextRange): Reading['cut'] {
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
    whole: languages.flatMap((language) =>
      cut.names[language].map((own) => `${animal.names[language]} ${own}`)
    ),
    animal: animal.names,
    words: ranges.map((range) => ({
      start: range.start,
      end: range.end,
      role: roles.get(range) ?? 'animal',
      known: animal.forms.test(range.word) || cut.forms.test(range.word) || LINK.test(range.word),
    })),
  };
}

const NOT_ONLY_WORDS = /[\p{N}\p{S}%]/u;
/** "🍎 Apples": a picture says nothing that a note needs. */
const PICTURES = /[\p{Extended_Pictographic}\u200D\uFE0F]/gu;
/** The words of a name without a digit; an amount in it ("a pinch") is not compared with the line. */
const cardWords = (name: string) => {
  const bare = cover(name, misreadNumbers(name), ' ');
  return productWords(cover(bare, quantityRanges(bare), ' '));
};
/** The same words, each as often, by the rule of the search: synonyms are one word. */
const sameName = (words: string[], name: string) => {
  const keys = (list: string[]) => list.map(wordKey).sort().join(' ');
  return words.length > 0 && keys(words) === keys(cardWords(name));
};
/** A name as typed but for case, accents, wide gaps and the signs around it; the order stays. */
const literal = (text: string) => {
  const folded = fold(text).replace(/\s+/g, ' ');
  const { start, end } = within(folded, { start: 0, end: folded.length }, NAME_EDGE);
  return folded.slice(start, end);
};
/** What is left of a line without these pieces. */
const without = (line: string, pieces: TextRange[]) =>
  line
    .split('')
    .map((sign, at) => (pieces.some(({ start, end }) => at >= start && at < end) ? ' ' : sign))
    .join('');

/** The person's own part of `noteFor`. */
function ownNote({ whole, shared, read }: ImportPart, names: string[]): string {
  if (shared) return whole;
  if (names.every((name) => literal(name) === literal(whole))) return '';
  // A number may be a part of a quantity or of the name, so nothing is taken out: "Milk 1 200 ml" is
  // not "Milk 1" with "200 ml".
  if (!read || names.some((name) => /\p{N}/u.test(name))) return whole;
  const { line, noted, dropped, cut } = read;
  const rest = without(line, [...noted, ...dropped]);
  if (NOT_ONLY_WORDS.test(rest.replace(PICTURES, ' '))) return whole;
  const words = productWords(rest);
  if (names.some((name) => sameName(words, name))) return noteOf(line, noted);

  if (!cut || productWords(without(rest, cut.words)).length > 0) return whole;
  const recognized = (known: string[]) =>
    names.filter((name) => known.some((one) => sameName(cardWords(one), name)));
  const meat = recognized(Object.values(cut.animal));
  const both = recognized(cut.whole);
  const found = both.length > 0 ? both : meat;
  if (found.length === 0) return whole;
  const said = (word: CutWord) =>
    word.role === 'animal' || (word.role === 'cut' && both.length > 0);
  const inCard = ({ start, end, known }: CutWord) =>
    known ||
    productWords(line.slice(start, end)).every((word) =>
      found.some((name) => cardWords(name).includes(word))
    );
  if (!cut.words.filter(said).every(inCard)) return whole;
  const kept = cut.words.filter((word) => !said(word));
  // "of" between the cut and its animal.
  while (kept.length > 0 && LINK.test(line.slice(kept[0].start, kept[0].end))) kept.shift();
  return noteOf(line, noted, kept);
}

/**
 * What a note says beyond the line itself. The AI repeats quantities of the line, and a window may
 * send back a whole note; only the rest is an addition. A number is a repeat only with all its signs.
 */
export function additionTo({ whole, read }: ImportPart, note = ''): string {
  const pieces = (from: string) => from.split(/[,;]\s+/);
  const own = [whole, read ? noteOf(read.line, read.noted) : ''];
  const measures = own.flatMap(pieces).map(literal);
  const words = (from: string) => ` ${productWords(from).join(' ')} `;
  const isSaid = (piece: string) =>
    NOT_ONLY_WORDS.test(piece)
      ? measures.includes(literal(piece))
      : words(whole).includes(words(piece)) || !words(piece).trim();
  return pieces(note)
    .filter((piece) => !isSaid(piece))
    .map((piece) => piece.trim())
    .join(', ');
}

/** Such a note is refused before anything is written, never cut. */
export const isAdditionTooLong = (part: ImportPart, note: string | undefined) =>
  additionTo(part, note).length > MAX_NOTE_ADDITION_CHARS;

/**
 * The note a line gets on a product with these names (FR-9): everything the person typed except the
 * name, then the addition of the AI. The name is recognized only when all that is left of the line
 * without its quantities is a name of the product, or the animal of a cut; the quantities stay in the
 * note, also when a name in one language has them. In any other case, and beside a name with a digit,
 * the note is the whole line, unless the line is the product's name in every language. A product
 * that shares its line with others (`shared`) always has the whole line. The window shows the result
 * and the route writes it.
 */
export function noteFor(part: ImportPart, names: string[], addition?: string): string | undefined {
  const parts = [ownNote(part, names), additionTo(part, addition)];
  return parts.filter(Boolean).join(', ') || undefined;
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

const namesProduct = (piece: string) =>
  HAS_LETTER.test(piece.length > MAX_READ_LINE_CHARS ? piece : piecesOf(readable(piece)).mask);

// "---", "=====", an empty checkbox: signs that only separate.
const SEPARATORS = new RegExp(`^[\\p{P}\\p{Z}\\p{C}=~\u2500-\u257F${BULLETS}]*$`, 'u');
/** "2 |", "500 g", "x": a number or a sign without a product; the window shows such a line as left out. */
export const isWithoutProduct = (text: string) =>
  (/[\p{N}\p{S}]/u.test(text) || ONLY_TIMES.test(timesOf(text))) &&
  !SEPARATORS.test(text) &&
  !namesProduct(text);

/** The products a line may stand for, as ranges of it. */
function partRanges(text: string): Array<TextRange & { shared: boolean }> {
  const parts: Array<TextRange & { named: boolean }> = [];
  let shared = false;
  for (const piece of separated(text, text.match(LIST_MARKER)?.[0].length ?? 0)) {
    const named = namesProduct(text.slice(piece.start, piece.end));
    const before = parts.at(-1);
    shared ||= !named && !SEPARATORS.test(text.slice(piece.start, piece.end));
    // "milk, 2 pcs" and "2 pcs, milk": a piece without a name is a note of its neighbour.
    if (before && !(named && before.named)) {
      before.end = piece.end;
      before.named ||= named;
    } else parts.push({ ...piece, named });
  }
  return parts.map(({ start, end }) => ({ start, end, shared }));
}

/** A product of a line whose pieces nobody can tell apart: its note is the whole line. */
const share = <T extends ImportPart>(part: T, { whole }: ImportPart): T => ({
  ...part,
  ...{ whole, note: whole, shared: true },
});

/** One line as typed: "Kefir 1,5 l" stays one product, "milk, bread 2 pcs" also has two parts. */
export function parseImportLine(typed: string): ImportLine {
  const line = readPart(typed);
  if (line.text.length > MAX_IMPORT_TEXT_CHARS) return { ...line, parts: [] };
  const parts = partRanges(line.text);
  return {
    ...line,
    parts:
      parts.length > 1
        ? parts.map(({ start, end, shared }, index) => {
            const part = readPart(line.text.slice(start, end), index > 0);
            return shared ? share(part, line) : part;
          })
        : [],
  };
}

/** What a choice is about: the line, or one product of it; `divided` when the AI made several of it. */
export function chosenLine(
  line: ImportLine,
  { part, divided }: { part?: number; divided?: true } = {}
): ImportLine {
  const own = part === undefined ? line : { ...line.parts[part], parts: [] };
  return divided && !own.shared ? share(own, own) : own;
}

/** Whether a product of a line would be read otherwise as a line of its own, so it needs its line. */
export const needsLine = ({ shared, whole }: ImportPart) => !!shared || NUMBER_INSIDE.test(whole);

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

/** The lines of a text the window shows, as typed: all but the ones that only separate. */
export function previewLines(text: string): string[] {
  return text
    .split(LINE_BREAK)
    .filter((line) => HAS_LETTER.test(line) || isBareDetail(line) || isWithoutProduct(line))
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
    // Too long to be read: maybe a paragraph of the steps, but nobody has looked.
    if (text.length > MAX_READ_LINE_CHARS) return verdict('check');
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

  // What stands above the ingredients may be the title or the first thing to buy.
  const plain = (index: number) =>
    !verdicts[index].out && !seen[index].measured && seen[index].text.length <= MAX_READ_LINE_CHARS;
  const above = [...verdicts.keys()].filter(
    (index) => index < ingredientsAt && !verdicts[index].out
  );
  for (const index of above) verdicts[index].check = true;
  if (ingredientsAt < 0 && lines.length > 2 && plain(0) && !seen[0].list) {
    const others = [...verdicts.keys()].slice(1).filter((index) => !verdicts[index].out);
    const measured = others.filter((index) => seen[index].measured).length;
    const recipe = others.length + 1 < lines.length;
    if (measured > 0 && (recipe || measured === others.length)) verdicts[0].check = true;
  }
  return verdicts;
}
