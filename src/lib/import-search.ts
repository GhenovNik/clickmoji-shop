import type { ImportLine, ImportPart } from '@/lib/import-lines';
import { cardNames, type ProductCard } from '@/lib/product-card';
import { exactOnly, mergeCards, type ProductDraft } from '@/lib/product-choice';
import { productWords, wordKey } from '@/lib/product-words';

// Which cards a line of the import has, and when its parts count. The route asks before it writes and
// the window before the person confirms (AGE-2096, FR-1), so both follow the rules of this file.

/** The cards of every term, in the order of the terms. A failure is an error, never "no cards". */
export type Search = (terms: string[]) => Promise<ProductCard[][]>;

export const draftNames = ({ nameRu, nameEn }: ProductDraft) => [nameRu, nameEn];

/** What a line or a part is looked for by: its names with more numbers first ("7 Up Zero"). */
export const partNames = ({ name, readings = [] }: ImportPart): string[] => [
  ...new Set([...readings.map((one) => one.name), name]),
];

export type Found = { cards: ProductCard[]; draftCards?: [ProductCard[], ProductCard[]] };

/** The same word, perhaps in another form or not typed to its end: "молока" and "молоко", "B1" and "B12". */
function isSameWord(a: string, b: string): boolean {
  if (wordKey(a) === wordKey(b)) return true;
  const longest = Math.max(a.length, b.length);
  let same = 0;
  while (same < a.length && a[same] === b[same]) same += 1;
  return same >= Math.max(2, longest - 1) || same >= Math.max(3, longest - 2);
}

/** How much two names have in common, from 0 to 1; a number alone is nothing in common. */
function likeness(typed: string[], own: string[]): number {
  const found = own.filter((word) => typed.some((other) => isSameWord(word, other)));
  if (!found.some((word) => /\p{L}/u.test(word))) return 0;
  return (2 * found.length) / (typed.length + own.length);
}

/**
 * What to offer for a line with a number when no card is exact. The first card is what "add the
 * suggested" takes, so it is the one whose name is most like a name of the line: "2 молока" is milk
 * and not "Заменитель молока для котят", "2 bottle brushes" are no "Body brush".
 */
function similar(plain: string, names: string[], lists: ProductCard[][]): ProductCard[] {
  const words = lists.find((list) => list.some(({ match }) => match === 'words'));
  const offered = words ?? mergeCards(lists[names.indexOf(plain)], ...lists);
  if (names.length === 1) return offered;
  const typed = names.map(productWords);
  const like = (card: ProductCard) =>
    Math.max(
      ...cardNames(card)
        .map(productWords)
        .flatMap((own) => typed.map((one) => likeness(one, own)))
    );
  return offered
    .map((card) => ({ card, like: like(card) }))
    .sort((a, b) => b.like - a.like)
    .map(({ card }) => card);
}

/**
 * The cards of every line or part, and of both names of its draft. The first name with an exact card
 * wins: the words as typed with their numbers, then without them, and for a cut of meat (AGE-2096,
 * FR-5) the animal and the cut together, then the animal. `noteFor` keeps in the note what the name
 * of the card does not say. Without an exact card the first name whose words are all in some name is
 * offered, else what is similar to any of them (`similar`).
 */
export async function searchNames(
  search: Search,
  wanted: Array<{ part: ImportPart; draft?: ProductDraft | null }>
): Promise<Found[]> {
  const terms = wanted.map(({ part, draft }) => ({
    names: partNames(part),
    drafts: draft ? draftNames(draft) : [],
  }));
  const byName = await search(terms.flatMap(({ names, drafts }) => [...names, ...drafts]));
  let offset = 0;
  const take = (count: number) => byName.slice(offset, (offset += count));
  const found = terms.map(({ names, drafts }, index): Found => {
    const lists = take(names.length);
    const [ru, en] = take(drafts.length);
    const cards =
      lists.find((list) => exactOnly(list).length > 0) ??
      similar(wanted[index].part.name, names, lists);
    return { cards, ...(drafts.length > 0 && { draftCards: [ru, en] }) };
  });

  const cuts = wanted.flatMap(({ part: { cut } }, index) =>
    cut && exactOnly(found[index].cards).length === 0 ? [{ cut, target: found[index] }] : []
  );
  if (cuts.length === 0) return found;
  const byCut = await search(cuts.flatMap(({ cut }) => [...cut.whole, cut.animal.ru]));
  offset = 0;
  for (const { cut, target } of cuts) {
    const whole = exactOnly(mergeCards(...byCut.slice(offset, (offset += cut.whole.length))));
    const animal = exactOnly(byCut[offset++]);
    if (whole.length + animal.length > 0) target.cards = whole.length > 0 ? whole : animal;
  }
  return found;
}

/** The parts of a line are candidates only while the whole line has no exact card. */
export const partsBeside = (line: ImportLine, cards: ProductCard[]): ImportPart[] =>
  exactOnly(cards).length > 0 ? [] : line.parts;
