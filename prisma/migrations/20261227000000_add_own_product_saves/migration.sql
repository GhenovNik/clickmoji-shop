BEGIN;
-- One row per person: the times (UTC) of the saves of their own products in the last hour, at most 60 (AGE-2090,
-- FR-5). The save counts itself here in its own transaction. Nothing reads or writes the table yet.
--
-- The foreign key locks "users" against writes for a moment. If that table is busy, the migration fails after at most
-- 5 seconds of waiting, instead of queueing requests behind it; nothing is added then.
SET LOCAL lock_timeout = '5s';

CREATE TABLE "own_product_saves" (
    "userId" TEXT NOT NULL,
    "savedAt" TIMESTAMP(3)[] NOT NULL DEFAULT ARRAY[]::TIMESTAMP(3)[],

    CONSTRAINT "own_product_saves_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "own_product_saves_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;
