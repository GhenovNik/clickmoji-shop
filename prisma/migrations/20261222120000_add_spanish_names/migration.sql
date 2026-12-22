BEGIN;
-- Each ALTER TABLE holds its table's exclusive lock until COMMIT. A busy table fails within 5 seconds
-- instead of blocking the shop while the migration waits; nothing is added then.
SET LOCAL lock_timeout = '5s';

-- Optional Spanish names. Existing rows keep NULL, and a reader falls back to the other languages.
ALTER TABLE "products" ADD COLUMN "nameEs" TEXT;
ALTER TABLE "product_variants" ADD COLUMN "nameEs" TEXT;
ALTER TABLE "categories" ADD COLUMN "nameEs" TEXT;

-- Spanish copies in the history snapshot, next to productNameEn, variantNameEn and categoryNameEn.
ALTER TABLE "list_history_items"
    ADD COLUMN "productNameEs" TEXT,
    ADD COLUMN "variantNameEs" TEXT,
    ADD COLUMN "categoryNameEs" TEXT;

COMMIT;
