// The one shape of an existing product or variant in hints and answers (AGE-1979). The picture is
// chosen from the stored fields by `productImageUrl`; a stored Unicode emoji is never a part of it.

/** `exact`: the same words; `words`: every typed word is in the name; `fuzzy`: only similar. */
export type CardMatch = 'exact' | 'words' | 'fuzzy';

export type CardVariant = {
  id: string;
  name: string;
  nameEn: string;
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: unknown;
};

export type ProductCard = CardVariant & {
  isCustom: boolean;
  category: {
    id: string;
    name: string;
    nameEn: string;
    emoji: string;
    isCustom: boolean;
    imageUrl: string | null;
  };
  variants: CardVariant[];
  match: CardMatch;
  /** The variant whose name matched, or null when the product itself did. */
  matchedVariant: CardVariant | null;
};

/** The id a person accepts or rejects: the variant's when the card is a variant. */
export function cardId(card: Pick<ProductCard, 'id' | 'matchedVariant'>): string {
  return card.matchedVariant?.id ?? card.id;
}
