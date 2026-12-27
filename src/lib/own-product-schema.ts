// The answers of the three routes of «My products» (AGE-2090, FR-4, FR-16) as one schema. The screen
// reads nothing of an answer that has not passed it: a field that is missing or of another type, or
// two fields that contradict each other, make the whole answer unreadable. Fields that are not here
// are dropped and are no error: the server may gain some.
import * as z from 'zod/mini';
import { hasNoVisiblePicture } from '@/lib/own-product';
import type { ProductCard } from '@/lib/product-card';

/** A JSON column: the server answers whatever it holds, so only its presence can be asked. */
const storedJson = z.custom<unknown>((value) => value !== undefined);

/** A version as the server writes it, so that two of them can be compared. */
const version = z.string().check(
  z.refine((value) => {
    const time = Date.parse(value);
    return !Number.isNaN(time) && new Date(time).toISOString() === value;
  })
);

const id = z.string().check(z.minLength(1));
const names = { id, name: z.string(), nameEn: z.string(), nameEs: z.nullable(z.string()) };
const pictures = {
  imageUrl: z.nullable(z.string()),
  imageTextLocale: z.nullable(z.string()),
  localizedImages: storedJson,
};

export const ownProductSchema = z
  .object({
    ...names,
    categoryId: id,
    category: z.object(names),
    ...pictures,
    isCustom: z.boolean(),
    /** False only when the picture is cleared completely. */
    hasPicture: z.boolean(),
    /** The version: a change names the one the person has seen. */
    updatedAt: version,
  })
  .check(
    z.refine(
      (product) => product.categoryId === product.category.id,
      'categoryId is another category'
    ),
    // A hidden former picture or a personal one may stand behind empty fields, never the opposite.
    z.refine(
      (product) => product.hasPicture || hasNoVisiblePicture(product),
      'hasPicture is false beside a picture'
    )
  );

export type OwnProduct = z.infer<typeof ownProductSchema>;

export const cardVariantSchema = z.object({ ...names, ...pictures, isOwn: z.boolean() });

export const cardCategorySchema = z.object({
  ...names,
  emoji: z.string(),
  isCustom: z.boolean(),
  imageUrl: z.nullable(z.string()),
});

export const productCardSchema = z
  .object({
    ...names,
    ...pictures,
    isCustom: z.boolean(),
    category: cardCategorySchema,
    variants: z.array(cardVariantSchema),
    match: z.enum(['exact', 'words', 'fuzzy']),
    // Only the id is read: the variant itself is the row of the card.
    matchedVariant: z.nullable(z.object({ id })),
    ofFamily: z.optional(z.literal(true)),
  })
  .check(
    z.refine(
      ({ variants, matchedVariant }) =>
        !matchedVariant || variants.some((variant) => variant.id === matchedVariant.id),
      'the found variant is not of the card'
    )
  );

/** The card as the screen shows it, with the found variant taken from its own list. */
export const withFoundVariant = (card: z.infer<typeof productCardSchema>) => ({
  ...card,
  matchedVariant: card.variants.find((variant) => variant.id === card.matchedVariant?.id) ?? null,
});

// The compiler keeps the schema and the shared card type together: what passes is a card, and no
// field of the card, of its category, of a variant or of its classes is left out of the schema.
type Card = ReturnType<typeof withFoundVariant>;
type Holds<T extends true> = T;
type NoneLeft<T extends never> = [T] extends [never] ? true : false;
export type CardAgreement = [
  Holds<Card extends ProductCard ? true : false>,
  Holds<NoneLeft<Exclude<keyof ProductCard, keyof Card>>>,
  Holds<NoneLeft<Exclude<keyof ProductCard['category'], keyof Card['category']>>>,
  Holds<NoneLeft<Exclude<keyof ProductCard['variants'][number], keyof Card['variants'][number]>>>,
  Holds<
    NoneLeft<
      Exclude<keyof NonNullable<ProductCard['matchedVariant']>, keyof Card['variants'][number]>
    >
  >,
  Holds<NoneLeft<Exclude<ProductCard['match'], Card['match']>>>,
];

export const listAnswerSchema = z.object({
  accountId: id,
  products: z.array(ownProductSchema).check(
    // Two rows of one product would be two answers to one question.
    z.refine((products) => new Set(products.map((one) => one.id)).size === products.length)
  ),
});

export const savedAnswerSchema = z.object({ accountId: id, product: ownProductSchema });

export const changedAnswerSchema = z.object({
  code: z.literal('PRODUCT_CHANGED'),
  accountId: id,
  product: ownProductSchema,
});

export const choiceAnswerSchema = z.object({
  code: z.literal('PRODUCT_CHOICE_REQUIRED'),
  accountId: id,
  productId: id,
  // The kind of the cards tells whether they can be turned down: all of the name itself, or none.
  cards: z.array(productCardSchema).check(
    z.minLength(1),
    z.refine(
      (cards) => new Set(cards.map((card) => card.match === 'exact')).size <= 1,
      'cards of the name and similar ones together'
    )
  ),
});

export const deletedAnswerSchema = z.object({
  success: z.literal(true),
  accountId: id,
  productId: id,
});

/** A refusal tells why in the language of the person. */
export const refusalSchema = z.object({ error: z.string(), code: z.optional(z.string()) });
