BEGIN;
-- Marks of allowed deletions of family rows, for the check of the backup: it cannot tell a family that ended from rows
-- that were lost, because the journal goes with the family. Nothing writes or reads this table yet.
--
-- "familyId" has no foreign key: the mark outlives the family. So this migration locks no existing table.
-- No name, no title and no id of a person, a list or a product belongs here.
CREATE TABLE "family_removals" (
    "id" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    -- The order inside one family: 1, 2, 3 without a gap, so that a lost mark is noticed. The writer takes the next one
    -- under the lock of the family. The database does not look for gaps; the check of the backup will.
    "number" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    -- The family itself was deleted. No default: whoever writes a mark says it.
    "familyEnded" BOOLEAN NOT NULL,
    -- How many rows were removed, those that a trigger or a cascade took included.
    "members" INTEGER NOT NULL DEFAULT 0,
    "lists" INTEGER NOT NULL DEFAULT 0,
    "items" INTEGER NOT NULL DEFAULT 0,
    "events" INTEGER NOT NULL DEFAULT 0,
    "notifications" INTEGER NOT NULL DEFAULT 0,
    "products" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "family_removals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "family_removals_number_check" CHECK ("number" > 0),
    CONSTRAINT "family_removals_reason_check" CHECK ("reason" IN ('left', 'removed', 'account_deleted', 'list_deleted', 'item_removed', 'product_deleted')),
    CONSTRAINT "family_removals_not_negative_check" CHECK (LEAST("members", "lists", "items", "events", "notifications", "products") >= 0),
    -- Also for a family that ended: its last member is a removed row. Not a sum, which could overflow.
    CONSTRAINT "family_removals_not_empty_check" CHECK (GREATEST("members", "lists", "items", "events", "notifications", "products") > 0)
);

CREATE UNIQUE INDEX "family_removals_familyId_number_key" ON "family_removals"("familyId", "number");
-- A family ends once.
CREATE UNIQUE INDEX "family_removals_one_ending_per_family_idx" ON "family_removals"("familyId") WHERE "familyEnded";

COMMIT;
