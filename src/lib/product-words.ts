import { PRODUCT_RELATED_WORD_GROUPS, PRODUCT_WORD_GROUPS } from './product-synonyms';

// The one definition of "a word of a product name" for the catalogue search, the confirmation of a
// new product and the import window. It is pure, so the server and the browser run the same code.

// Letters written with a mark that does not change the word for the search. The Russian
// short i and the Spanish `ñ` are letters of their own and are not listed; yo is read as ye.
export const FOLDED_LETTERS = 'ёáàâäãåéèêëíìîïóòôöõúùûüçý';
export const FOLDED_TO = 'еaaaaaaeeeeiiiiooooouuuucy';

const folding = new Map([...FOLDED_LETTERS].map((letter, index) => [letter, FOLDED_TO[index]]));

// A prefix shorter than this reaches a synonym too easily ("ma" would mean "manzana" and "apple").
const MIN_SYNONYM_PREFIX = 3;

/** Lower case without marks, the way every word of a name is compared. */
export function fold(value: string): string {
  return value
    .normalize('NFC')
    .toLowerCase()
    .replace(/./gu, (letter) => folding.get(letter) ?? letter);
}

/** The words of a name in their written order, without case, punctuation and marks. */
export function productWords(value: string): string[] {
  return fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

const GROUPS = PRODUCT_WORD_GROUPS.map((group) => productWords(group));
const groupOf = new Map(GROUPS.flatMap((group, index) => group.map((word) => [word, index])));
const RELATED_GROUPS = PRODUCT_RELATED_WORD_GROUPS.map((group) => productWords(group));

/** One key for all words of a synonym group; a word outside the dictionary is its own key. */
export function wordKey(word: string): string {
  const group = groupOf.get(word);
  return group === undefined ? word : `#${group}`;
}

/**
 * Compares two names the way a confirmation does: the same words in the same order. A name
 * without any letter or digit is compared as it was typed.
 */
export function nameKey(value: string): string {
  return productWords(value).join(' ') || value.trim();
}

/** The synonyms a typed word may stand for, whole or as the beginning of a group member. */
export function synonymsOf(word: string): string[] {
  const exact = groupOf.get(word);
  const groups = new Set(exact === undefined ? [] : [exact]);
  if (word.length >= MIN_SYNONYM_PREFIX) {
    for (const [member, index] of groupOf) if (member.startsWith(word)) groups.add(index);
  }
  return [...groups].flatMap((index) => GROUPS[index]);
}

/**
 * Related words that name different products (whole or prefix >= MIN_SYNONYM_PREFIX).
 * Used ONLY for surfacing rejectable `words` hints, never for `wordKey` or `sameWordSet`.
 */
export function relatedWordsOf(word: string): string[] {
  const groups = new Set<number>();
  RELATED_GROUPS.forEach((group, index) => {
    if (
      group.includes(word) ||
      (word.length >= MIN_SYNONYM_PREFIX && group.some((member) => member.startsWith(word)))
    ) {
      groups.add(index);
    }
  });
  return [...new Set([...groups].flatMap((index) => RELATED_GROUPS[index]))];
}

/** Every word a typed word may match as a `words` hint (synonyms and related words). */
export function hintWordsOf(word: string): string[] {
  return [...new Set([...synonymsOf(word), ...relatedWordsOf(word)])];
}

/** A typed word is found when a card word starts with it, is a synonym, or is a related word. */
export function wordMatcher(word: string): (cardWord: string) => boolean {
  const hints = new Set(hintWordsOf(word));
  return (cardWord) => cardWord.startsWith(word) || hints.has(cardWord);
}

export function sameWordSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a.map(wordKey));
  const right = new Set(b.map(wordKey));
  return left.size > 0 && left.size === right.size && [...left].every((key) => right.has(key));
}

function wordOrderKeys(words: readonly string[]): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const word of words) {
    const key = wordKey(word);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

export function sameWordOrder(a: readonly string[], b: readonly string[]): boolean {
  const left = wordOrderKeys(a);
  const right = wordOrderKeys(b);
  return (
    left.length > 0 &&
    left.length === right.length &&
    left.every((key, index) => key === right[index])
  );
}

/**
 * Resolves an exact word-set collision (AGE-1979, FR-4): when two or more exact cards share the
 * typed word set, only a unique card keeping the typed word order stays exact. Without a
 * collision, or when zero or two or more cards keep the order, returns null (all stay exact).
 */
export function exactByWordOrder<T>(
  typed: readonly string[],
  exactCards: readonly T[],
  nameWords: (card: T) => readonly (readonly string[])[]
): Set<T> | null {
  if (exactCards.length < 2) return null;
  const ordered = exactCards.filter((card) =>
    nameWords(card).some((words) => sameWordOrder(typed, words))
  );
  return ordered.length === 1 ? new Set(ordered) : null;
}
