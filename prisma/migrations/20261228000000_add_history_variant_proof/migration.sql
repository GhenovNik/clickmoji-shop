BEGIN;
-- True only when the variant was visible to the owner of the history at unlink time (AGE-2159).
-- Neither a missing link nor productWasOwn proves that for existing rows. Leave them false.
-- The constant default avoids rewriting rows. Bound the wait for the only table lock.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "list_history_items" ADD COLUMN "variantWasVisible" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
