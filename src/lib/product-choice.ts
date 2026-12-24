import { cardId, type CardMatch, type ProductCard } from '@/lib/product-card';
import { nameKey } from '@/lib/product-words';

// The one decision table for "add an existing card or create a product" (AGE-1979, FR-6).
// smart-create and the text import search again on every step and ask `decide`; nobody else repeats
// these rules. The browser only shows the answer and sends back what the person pressed.

/** A new product the AI proposed and nobody has created yet. */
export type ProductDraft = {
  nameRu: string;
  nameEn: string;
  categoryId: string;
  /** What the person typed in the Spanish interface. Only smart-create proposes and saves it. */
  nameEs?: string;
};

/** An explicit press: "none of the shown cards is it, create this one". */
export type Confirmation = {
  /** The name the person saw on the line or in the field. */
  name: string;
  /** Ids (see `cardId`) of the `words` and `fuzzy` cards that were shown and rejected. */
  rejected: string[];
  /** The draft the person saw; absent when there was none. */
  draft?: ProductDraft;
};

export type Decision =
  /** Rule 2: the person's own words name exactly one card. */
  | { action: 'use'; card: ProductCard }
  /** Rule 2 for a composite line: every part names exactly one card. */
  | { action: 'useParts'; cards: ProductCard[] }
  /** Rules 3, 4 (`exact`: take a card or rename) and 5 (`similar`: may be rejected). */
  | { action: 'choose'; reason: 'exact' | 'similar'; cards: ProductCard[] }
  /** Rule 4a: one product or several. */
  | { action: 'split' }
  /** Rules 6 and 7: there is no draft yet. `confirmed` tells whether a person asked for one. */
  | { action: 'analyze'; confirmed: boolean }
  /** Rule 8: the draft waits for a person. */
  | { action: 'confirm' }
  /** Rule 9. */
  | { action: 'create'; draft: ProductDraft };

export const exactOnly = (cards: ProductCard[]) => cards.filter((card) => card.match === 'exact');

const MATCH_ORDER: CardMatch[] = ['exact', 'words', 'fuzzy'];

/** One list without repeats; a card found twice keeps its better class and earlier place. */
export function mergeCards(...lists: ProductCard[][]): ProductCard[] {
  const byId = new Map<string, ProductCard>();
  for (const card of lists.flat()) {
    const known = byId.get(cardId(card));
    if (!known || MATCH_ORDER.indexOf(card.match) < MATCH_ORDER.indexOf(known.match)) {
      byId.set(cardId(card), card);
    }
  }
  return [...byId.values()];
}

function sameDraft(a: ProductDraft | undefined, b: ProductDraft | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.nameRu === b.nameRu &&
    a.nameEn === b.nameEn &&
    a.nameEs === b.nameEs &&
    a.categoryId === b.categoryId
  );
}

/**
 * The rules from top to bottom; the first that applies wins. Rule 1 (a failed search) is not here:
 * the caller has no cards then and must answer with an error.
 *
 * `cards` are the current matches of the person's words; `draftCards` holds `[ru, en]` matches of
 * the draft's two names, and `suggestedCards` holds non-exact hints (such as `existingProductId`
 * from the AI). `parts` are the current matches of the parts of a composite line, only for the
 * import and only until the person says that the line is one product. `divided`: the AI made several
 * products of the line, so its words name all of them together. A card with these words is only offered,
 * and not even that when there is a draft: then the draft decides.
 */
export function decide({
  name,
  cards: found,
  parts,
  draft,
  draftCards,
  suggestedCards = [],
  confirmation,
  divided = false,
}: {
  name: string;
  cards: ProductCard[];
  parts?: ProductCard[][];
  draft?: ProductDraft;
  draftCards?: [ProductCard[], ProductCard[]];
  suggestedCards?: ProductCard[];
  confirmation?: Confirmation;
  divided?: boolean;
}): Decision {
  const cards = divided && draft ? [] : found;
  const exact = exactOnly(cards);
  if (exact.length === 1 && !divided) return { action: 'use', card: exact[0] };
  if (exact.length > 0) return { action: 'choose', reason: 'exact', cards: exact };

  if (parts && parts.length > 0) {
    const partExact = parts.map(exactOnly);
    if (partExact.every((found) => found.length === 1)) {
      return { action: 'useParts', cards: partExact.map(([card]) => card) };
    }
  }

  // Rule 4 (AGE-1979, FR-3): a draft gives a non-rejectable exact only when BOTH its Russian and
  // English names exact-match the very same card (same product and same variant, or both product).
  if (draftCards) {
    const [ruExact, enExact] = draftCards.map(exactOnly);
    const enExactIds = new Set(enExact.map(cardId));
    const bothExact = mergeCards(ruExact.filter((card) => enExactIds.has(cardId(card))));
    if (bothExact.length > 0) return { action: 'choose', reason: 'exact', cards: bothExact };
  }

  if (parts?.some((found) => found.length > 0)) return { action: 'split' };

  // A confirmation of another name or of another draft is no confirmation.
  const valid =
    !!confirmation &&
    nameKey(confirmation.name) === nameKey(name) &&
    sameDraft(confirmation.draft, draft);
  const rejected = new Set(valid ? confirmation.rejected : []);
  const current = mergeCards(cards, ...(draftCards ?? []), suggestedCards);
  const fresh = current.filter((card) => !rejected.has(cardId(card)));
  if (fresh.length > 0) {
    const seen = current.filter((card) => rejected.has(cardId(card)));
    return { action: 'choose', reason: 'similar', cards: [...fresh, ...seen] };
  }

  if (!draft) return { action: 'analyze', confirmed: valid };
  return valid ? { action: 'create', draft } : { action: 'confirm' };
}
