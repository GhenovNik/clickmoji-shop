// The legacy English picture columns (`products.imageUrlEn`, `product_variants.imageUrlEn`,
// `list_history_items.productImageUrlEn`) stay in the database until AGE-1667 Ya6 drops them, as
// a write-only rollback mirror. A query that serves a row to a client or to the app omits them, so
// the old column never leaves the database: display reads the picture dictionary only. A
// compatibility key of an exported file is computed from the dictionary (`src/lib/account.ts`),
// never taken from the column.
//
// The stored Unicode emoji of products, variants and history snapshots (AGE-1979) is omitted for
// the same reason: it looks different on every device, so the app shows a picture or one
// placeholder. The values stay in the database and in the account export.
//
// The owner of a variant (AGE-1980) is omitted too: an answer says `isOwn`, never whose it is.
//
// Pass these as `omit` next to an `include` (a query with an explicit `select` already names
// every field it returns and needs none).
export const PRODUCT_OMIT = { imageUrlEn: true, emoji: true } as const;
export const VARIANT_OMIT = { imageUrlEn: true, emoji: true, createdById: true } as const;
/** For a query whose rows go through `markVariant`, which turns the owner into the mark `isOwn`. */
export const OWNED_VARIANT_OMIT = { ...VARIANT_OMIT, createdById: false } as const;
export const HISTORY_ITEM_OMIT = {
  productImageUrlEn: true,
  productEmoji: true,
  variantEmoji: true,
  // Only visibleSnapshotItems needs these proofs; neither belongs in an answer.
  productWasOwn: true,
  variantWasVisible: true,
} as const;
