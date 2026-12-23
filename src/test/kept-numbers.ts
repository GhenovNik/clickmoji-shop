// The check of AC-11 of AGE-2096 for quantities. It is written apart from the import on purpose: it
// takes no function and no word list of it. The words here are those of the examples of the reviews.

const NUMBER = String.raw`[\p{L}\p{N}]*\p{N}[\p{L}\p{N}]*`;
const ABOUT = String.raw`(?:(?:about|около|unos) |~ ?)`;
/** The second word of a unit, with or without full stops: the "l" of a Russian tablespoon. */
const MORE = String.raw`(?:\.? ?л(?!\p{L}))`;
const IN_WORDS = String.raw`(?<!\p{L})(?:half an? \p{L}+|pinch|полстакана|щепотка|media taza|pizca)(?!\p{L})`;
/**
 * A quantity in one piece: "about" in front of it, numbers with groups of thousands ("7 901 234"), a
 * fraction behind a whole number ("1 1/2"), signs between numbers ("1,5", "2–3", "2 - 3"), "%" or a
 * misread "|", and the unit behind it. Or a quantity in words.
 */
const QUANTITY = new RegExp(
  String.raw`(?<number>${IN_WORDS}|${ABOUT}?(?:(?<![\p{L}\p{N}])[1-9]\p{N}{0,2}(?: \p{N}{3})+(?![\p{L}\p{N}])|(?:\p{N}+ (?=\p{N}+[/⁄]))?${NUMBER})` +
    String.raw`(?:(?:[.,/⁄–—-]| [–—-] )(?=\p{N})${NUMBER})*(?: ?[%|])?)(?: (?<word>\p{L}+${MORE}?))?`,
  'gu'
);
type Quantity = { number: string; word: string };

const plain = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/(?!\u0306)\p{M}/gu, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(/^[ .,;:–—-]+|[ .,;:–—-]+$/gu, '');
const wordsOf = (text: string): string[] => plain(text).match(/\p{L}+/gu) ?? [];
export const quantitiesIn = (text: string): Quantity[] =>
  [...plain(text).matchAll(QUANTITY)].map(({ groups }) => ({
    number: groups?.number ?? '',
    // "pinch of salt": the word behind a quantity in words is no unit.
    word: /\p{N}/u.test(groups?.number ?? '') ? (groups?.word ?? '') : '',
  }));
const written = ({ number, word }: Quantity) => `${number} ${word}`.trim();

/**
 * The quantities of a line that a person can no longer read. Each must be whole in the note, in the
 * order of the line and as often as typed. Or the line is every name, letter by letter: a quantity in
 * the name of one language, or a piece of it in the name and the rest in the note, is a loss.
 */
export function lostNumbers(line: string, note: string, names: string[]): string[] {
  if (names.every((name) => plain(name) === plain(line))) return [];

  const typed = quantitiesIn(line);
  const numbered = names.some((name) => /\p{N}/u.test(name));
  const inNote = quantitiesIn(note);
  // "2 pork neck" is "2, neck" beside "Pork": the word behind the number was no unit. A name with a
  // number may have the unit as well, so there the word must stand behind the number in the note.
  const isApart = (word: string) =>
    !numbered &&
    [...wordsOf(note), ...names.flatMap(wordsOf)].some(
      (own) => own === word || (word.length > 4 && own.startsWith(word.slice(0, 4)))
    );
  let at = 0;
  return typed
    .map((one) => {
      const found = inNote.findIndex(
        (own, index) =>
          index >= at &&
          own.number === one.number &&
          (own.word === one.word || (!own.word && isApart(one.word)))
      );
      if (found < 0) return written(one);
      at = found + 1;
      return '';
    })
    .filter(Boolean);
}

/** The same text with its numbers in the opposite order: "Milk 5,1 l" for "Milk 1,5 l". */
export function rearranged(text: string): string {
  const numbers = text.match(/\d+/g) ?? [];
  return text.replace(/\d+/g, () => numbers.pop() ?? '');
}
