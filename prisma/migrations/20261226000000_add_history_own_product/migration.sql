BEGIN;
-- True: the row was about a product of the person who owns the history (AGE-2090). It is for rows whose product is
-- deleted and whose origin is therefore unknown otherwise. Present rows get false, and nothing reads or writes the
-- column yet.
--
-- The constant default makes this a change of the catalogue only: no row is rewritten. Only this table is locked, and
-- the migration holds nothing else while it waits, so it cannot deadlock with a request. If the table is busy, it
-- fails after at most 5 seconds of waiting, instead of queueing requests behind it; nothing is added then.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "list_history_items" ADD COLUMN "productWasOwn" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
