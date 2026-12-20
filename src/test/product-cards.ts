import type { CardMatch, CardVariant, ProductCard } from '@/lib/product-card';

/** A product card as GET /api/search returns it. */
export function productCard(
  id: string,
  name: string,
  nameEn: string,
  match: CardMatch = 'exact',
  rest: Partial<ProductCard> = {}
): ProductCard {
  return {
    id,
    name,
    nameEn,
    isCustom: false,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    category: {
      id: 'dairy',
      name: 'Молочное',
      nameEn: 'Dairy',
      emoji: '🧺',
      isCustom: false,
      imageUrl: null,
    },
    variants: [],
    match,
    matchedVariant: null,
    ...rest,
  };
}

export function cardVariant(id: string, name: string, nameEn: string): CardVariant {
  return { id, name, nameEn, imageUrl: null, imageTextLocale: null, localizedImages: null };
}
