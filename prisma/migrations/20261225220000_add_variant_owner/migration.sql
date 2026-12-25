BEGIN;
-- The person whose own variant a row is (AGE-1980). Null: a shared variant, as every present row stays.
-- Nothing reads or writes the column yet.
--
-- Both tables are locked before anything is added, in the order in which the application locks them: "users" against
-- writes, then "product_variants" against reads and writes. ALTER TABLE alone would take them in the opposite order
-- and could deadlock with a request. If one is busy, the migration fails after at most 5 seconds of waiting for it,
-- instead of queueing requests behind it; nothing is added then.
SET LOCAL lock_timeout = '5s';
LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "product_variants" IN ACCESS EXCLUSIVE MODE;

ALTER TABLE "product_variants" ADD COLUMN "createdById" TEXT;

-- A delete of a user searches by the owner.
CREATE INDEX "product_variants_createdById_idx" ON "product_variants"("createdById");

-- CASCADE, not SET NULL as on "products": a variant without an owner is a shared one, so SET NULL would show a private
-- name to everybody.
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
