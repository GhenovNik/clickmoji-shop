import type { ImportLine, ImportPart } from '@/lib/import-lines';
import type { ProductCard } from '@/lib/product-card';
import { exactOnly, mergeCards, type ProductDraft } from '@/lib/product-choice';

// Which cards a line of the import has, and when its parts count. The route asks before it writes and
// the preview before the person confirms (AGE-2096, FR-1), so both follow the rules of this file.

/** The cards of every term, in the order of the terms. A failure is an error, never "no cards". */
export type Search = (terms: string[]) => Promise<ProductCard[][]>;

export const draftNames = ({ nameRu, nameEn }: ProductDraft) => [nameRu, nameEn];

export type Found = { cards: ProductCard[]; draftCards?: [ProductCard[], ProductCard[]] };

/**
 * The cards of every line or part, and of both names of its draft. A cut of meat (AGE-2096, FR-5)
 * without an exact card for the words as typed gets the exact cards of the animal and the cut
 * together, else those of the animal; `noteFor` then keeps the cut in the note.
 */
export async function searchNames(
  search: Search,
  wanted: Array<{ part: ImportPart; draft?: ProductDraft | null }>
): Promise<Found[]> {
  const terms = wanted.map(({ part, draft }) => [part.name, ...(draft ? draftNames(draft) : [])]);
  const byName = await search(terms.flat());
  let offset = 0;
  const found = terms.map((names): Found => {
    const [cards, ru, en] = byName.slice(offset, (offset += names.length));
    return { cards, ...(names.length === 3 && { draftCards: [ru, en] }) };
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
