import { localizedName, namesOf, spanishName, type LocalizedName } from '@/lib/catalog-name';
import { variantImageUrl, type CatalogLocale } from '@/lib/product-image';

// The one shape of an existing product or variant in hints and answers (AGE-1979). The picture is
// chosen from the stored fields by `variantImageUrl`; a stored Unicode emoji is never a part of it.

/** `exact`: the same words; `words`: every typed word is in the name; `fuzzy`: only similar. */
export type CardMatch = 'exact' | 'words' | 'fuzzy';

export type CardVariant = {
  id: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: unknown;
  /** The caller made this variant. Absent only in a stored answer of the version before AGE-1980. */
  isOwn?: boolean;
};

export type ProductCard = Omit<CardVariant, 'isOwn'> & {
  isCustom: boolean;
  category: {
    id: string;
    name: string;
    nameEn: string;
    nameEs?: string | null;
    emoji: string;
    isCustom: boolean;
    imageUrl: string | null;
  };
  variants: CardVariant[];
  match: CardMatch;
  /** The variant whose name matched, or null when the product itself did. */
  matchedVariant: CardVariant | null;
  /** Only in the search of a family list: a product of this family, which a member may delete. */
  ofFamily?: true;
};

/** A product, or one variant of it: enough to name it and to put it into a list. */
export type NamedCard = LocalizedName & {
  id: string;
  matchedVariant: (LocalizedName & { id: string }) | null;
};

/** The id a person accepts or rejects: the variant's when the card is a variant. */
export function cardId(card: Pick<ProductCard, 'id' | 'matchedVariant'>): string {
  return card.matchedVariant?.id ?? card.id;
}

/** "Product" or "Product (Variant)" in the interface language. */
export function cardName(card: NamedCard, locale: CatalogLocale): string {
  const product = localizedName(card, locale);
  return card.matchedVariant
    ? `${product} (${localizedName(card.matchedVariant, locale)})`
    : product;
}

/** Every name the search knows a card by: of the product, of its variant and of both together. */
export function cardNames(card: ProductCard): string[] {
  const of = (one: LocalizedName) =>
    [one.name, one.nameEn, spanishName(namesOf(one))].filter((name) => !!name) as string[];
  const product = of(card);
  if (!card.matchedVariant) return product;
  const variant = of(card.matchedVariant);
  return [
    ...product,
    ...variant,
    ...variant.flatMap((own) => product.map((name) => `${name} ${own}`)),
  ];
}

/** The variant's own picture, then the product's, then null for the placeholder. */
export function cardImageUrl(card: ProductCard, locale: CatalogLocale): string | null {
  return variantImageUrl(card, card.matchedVariant, locale);
}
