BEGIN;
-- Families, their shared lists, journal, notifications and products. Nothing reads or writes these tables yet;
-- the rules below hold for every writer, also for code that does not know about families.
--
-- First everything that touches only the new tables, then the statements that lock existing ones, held until COMMIT:
-- "users" and "product_variants" against writes, "products" against reads and writes. They are locked in the order
-- in which the application locks them, so the two cannot wait for each other. If one is busy, the migration fails
-- within 5 seconds instead of queueing requests behind it; nothing is added then.
SET LOCAL lock_timeout = '5s';

CREATE TABLE "families" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    -- The open invitation: only the hash of its token.
    "inviteHash" TEXT,
    "inviteUntil" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "families_pkey" PRIMARY KEY ("id")
);

-- The primary key is the person: at most one family each.
CREATE TABLE "family_members" (
    "userId" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "family_members_pkey" PRIMARY KEY ("userId")
);

-- "publishedAt" null: a draft, seen by its author only.
CREATE TABLE "family_lists" (
    "id" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "authorId" TEXT,
    "assigneeId" TEXT,
    "completedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "family_lists_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "family_lists_completed_published_check" CHECK ("completedAt" IS NULL OR "publishedAt" IS NOT NULL)
);

-- The names are copies taken when the item was added, so the item stays readable without its product.
CREATE TABLE "family_items" (
    "id" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "productId" TEXT,
    "variantId" TEXT,
    "productName" TEXT NOT NULL,
    "productNameEn" TEXT,
    "productNameEs" TEXT,
    "variantName" TEXT,
    "variantNameEn" TEXT,
    "variantNameEs" TEXT,
    "note" TEXT,
    "isPurchased" BOOLEAN NOT NULL DEFAULT false,
    "purchasedAt" TIMESTAMP(3),
    "addedById" TEXT,
    "purchasedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "family_items_pkey" PRIMARY KEY ("id")
);

-- The journal. "subjectId" is the person concerned. No name of a person is stored.
CREATE TABLE "family_events" (
    "id" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "actorId" TEXT,
    "subjectId" TEXT,
    "type" TEXT NOT NULL,
    "listId" TEXT,
    "listName" TEXT,
    "productName" TEXT,
    "productNameEn" TEXT,
    "productNameEs" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "family_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "family_notifications" (
    "id" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "actorId" TEXT,
    "listId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),

    CONSTRAINT "family_notifications_pkey" PRIMARY KEY ("id")
);

-- Every foreign key is the first column of an index, because a delete of the row it points to searches by it.
CREATE UNIQUE INDEX "families_inviteHash_key" ON "families"("inviteHash");
CREATE INDEX "family_members_familyId_joinedAt_idx" ON "family_members"("familyId", "joinedAt");
CREATE INDEX "family_lists_familyId_idx" ON "family_lists"("familyId");
CREATE INDEX "family_lists_authorId_idx" ON "family_lists"("authorId");
CREATE INDEX "family_lists_assigneeId_idx" ON "family_lists"("assigneeId");
CREATE INDEX "family_lists_completedById_idx" ON "family_lists"("completedById");
CREATE INDEX "family_items_listId_idx" ON "family_items"("listId");
CREATE INDEX "family_items_productId_idx" ON "family_items"("productId");
CREATE INDEX "family_items_variantId_idx" ON "family_items"("variantId");
CREATE INDEX "family_items_addedById_idx" ON "family_items"("addedById");
CREATE INDEX "family_items_purchasedById_idx" ON "family_items"("purchasedById");
CREATE INDEX "family_events_familyId_createdAt_idx" ON "family_events"("familyId", "createdAt");
CREATE INDEX "family_events_actorId_idx" ON "family_events"("actorId");
CREATE INDEX "family_events_subjectId_idx" ON "family_events"("subjectId");
CREATE INDEX "family_events_listId_idx" ON "family_events"("listId");
CREATE UNIQUE INDEX "family_notifications_recipientId_listId_event_key" ON "family_notifications"("recipientId", "listId", "event");
CREATE INDEX "family_notifications_actorId_idx" ON "family_notifications"("actorId");
CREATE INDEX "family_notifications_listId_idx" ON "family_notifications"("listId");

-- Keys between the new tables.
ALTER TABLE "family_members" ADD CONSTRAINT "family_members_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "families"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "family_lists" ADD CONSTRAINT "family_lists_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "families"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "family_items" ADD CONSTRAINT "family_items_listId_fkey" FOREIGN KEY ("listId") REFERENCES "family_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "family_events" ADD CONSTRAINT "family_events_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "families"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "family_events" ADD CONSTRAINT "family_events_listId_fkey" FOREIGN KEY ("listId") REFERENCES "family_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- To the membership, not to the user: leaving the family removes the notifications.
ALTER TABLE "family_notifications" ADD CONSTRAINT "family_notifications_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "family_members"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "family_notifications" ADD CONSTRAINT "family_notifications_listId_fkey" FOREIGN KEY ("listId") REFERENCES "family_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The only place that handles a departure, whatever deletes the membership. The service names the actor and the
-- reason in two transaction-local settings; without them the event says "left" and has no actor:
--   clickmoji.family_departure_actor   the id of the user who acts
--   clickmoji.family_departure_reason  left | removed | account_deleted
CREATE FUNCTION handle_family_departure() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    actor text := NULLIF(current_setting('clickmoji.family_departure_actor', true), '');
    reason text := COALESCE(NULLIF(current_setting('clickmoji.family_departure_reason', true), ''), 'left');
    previous_write text := COALESCE(current_setting('clickmoji.family_product_write', true), '');
    -- The columns hold UTC, whatever the time zone of the session is.
    departed_at timestamp(3) := clock_timestamp() AT TIME ZONE 'UTC';
BEGIN
    IF reason NOT IN ('left', 'removed', 'account_deleted') THEN
        RAISE EXCEPTION 'unknown reason of a family departure: %', reason USING ERRCODE = '22023';
    END IF;

    -- Departures and joins of one family go one after the other: this waits for a join that has not committed, so
    -- the check for remaining members below sees it. No row: the family itself is being deleted.
    PERFORM FROM families WHERE id = OLD."familyId" FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF NOT EXISTS (SELECT FROM family_members WHERE "familyId" = OLD."familyId") THEN
        -- Nobody is left: the family goes with its lists, journal and products. The guard of family products
        -- lets this one delete through and then gets its previous value back.
        PERFORM set_config('clickmoji.family_product_write', OLD."familyId", true);
        DELETE FROM families WHERE id = OLD."familyId";
        PERFORM set_config('clickmoji.family_product_write', previous_write, true);
        RETURN NULL;
    END IF;

    UPDATE families SET "inviteHash" = NULL, "inviteUntil" = NULL, revision = revision + 1
    WHERE id = OLD."familyId";
    DELETE FROM family_lists
    WHERE "familyId" = OLD."familyId" AND "authorId" = OLD."userId" AND "publishedAt" IS NULL;
    UPDATE family_lists SET "assigneeId" = NULL, "updatedAt" = departed_at
    WHERE "familyId" = OLD."familyId" AND "assigneeId" = OLD."userId" AND "completedAt" IS NULL;
    INSERT INTO family_events (id, "familyId", "actorId", "subjectId", type, "createdAt")
    VALUES (gen_random_uuid()::text, OLD."familyId", actor, OLD."userId", 'member_' || reason, departed_at);
    RETURN NULL;
END;
$$;

CREATE TRIGGER handle_family_departure
AFTER DELETE ON family_members
FOR EACH ROW EXECUTE FUNCTION handle_family_departure();

-- A product of a family is written only in a transaction that names this family in clickmoji.family_product_write,
-- and it never changes its family. The setting is not an authorization: the service sets it after its membership check,
-- with SET LOCAL or set_config(..., true), so that it ends with the transaction. After that a reused connection
-- reads an empty string, not NULL. A delete by a cascade, for example of the category, comes here as well.
CREATE FUNCTION guard_family_product() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    product_id text := CASE WHEN TG_OP = 'INSERT' THEN NEW.id ELSE OLD.id END;
    product_family text := CASE WHEN TG_OP = 'INSERT' THEN NEW."familyId" ELSE OLD."familyId" END;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW."familyId" IS DISTINCT FROM OLD."familyId" THEN
        RAISE EXCEPTION 'the family of a product never changes: %', product_id USING ERRCODE = '23514';
    END IF;
    IF product_family IS NOT NULL
       AND product_family IS DISTINCT FROM NULLIF(current_setting('clickmoji.family_product_write', true), '') THEN
        RAISE EXCEPTION 'a family product is written only by its family: %', product_id USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

-- Family products have no variants, so no writer of variants can meet one. AFTER, not BEFORE: the foreign key is
-- checked first, so a family product that was committed between an earlier look and that check cannot slip through.
CREATE FUNCTION guard_family_product_variant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT FROM products WHERE id = NEW."productId" AND "familyId" IS NOT NULL) THEN
        RAISE EXCEPTION 'a family product has no variants: %', NEW."productId" USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

-- From here on existing tables are locked. RESTRICT: a user who is in a family cannot be deleted, whatever code asks, so an
-- account deletion that forgot the family loses nothing. The membership is deleted first, then the user.
ALTER TABLE "family_members" ADD CONSTRAINT "family_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "family_lists"
    ADD CONSTRAINT "family_lists_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "family_lists_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "family_lists_completedById_fkey" FOREIGN KEY ("completedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "family_items"
    ADD CONSTRAINT "family_items_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "family_items_purchasedById_fkey" FOREIGN KEY ("purchasedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "family_events"
    ADD CONSTRAINT "family_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "family_events_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "family_notifications" ADD CONSTRAINT "family_notifications_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The products of a family have no personal owner and are not in the shared catalogue.
ALTER TABLE "products"
    ADD COLUMN "familyId" TEXT,
    ADD CONSTRAINT "products_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "families"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "products_family_scope_check" CHECK ("familyId" IS NULL OR ("isGlobal" = false AND "createdById" IS NULL));
CREATE INDEX "products_familyId_idx" ON "products"("familyId");
CREATE TRIGGER guard_family_product
BEFORE INSERT OR UPDATE OR DELETE ON products
FOR EACH ROW EXECUTE FUNCTION guard_family_product();
ALTER TABLE "family_items" ADD CONSTRAINT "family_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "family_items" ADD CONSTRAINT "family_items_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE TRIGGER guard_family_product_variant
AFTER INSERT OR UPDATE OF "productId" ON product_variants
FOR EACH ROW EXECUTE FUNCTION guard_family_product_variant();

COMMIT;
