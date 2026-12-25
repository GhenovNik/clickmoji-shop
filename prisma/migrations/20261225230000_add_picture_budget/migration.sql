BEGIN;
-- The account of paid picture calls and the tables of personal pictures (AGE-2098). Nothing reads or writes these
-- tables yet; the rules below hold for every writer, also for a version of the site that does not know them.
--
-- First everything that touches only the new tables, then the statements that lock existing ones against writes, held
-- until COMMIT: "users", "products", "ai_monthly_budgets", in the order in which the application locks them. If one is
-- busy, the migration fails after 5 seconds of waiting for it instead of queueing requests behind it; nothing is
-- added then.
SET LOCAL lock_timeout = '5s';

-- The pictures that were saved, one per product.
CREATE TABLE "personal_emojis" (
    "token" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "personal_emojis_pkey" PRIMARY KEY ("token"),
    CONSTRAINT "personal_emojis_bytes_check" CHECK (octet_length("bytes") BETWEEN 1 AND 307200)
);

-- The primary key is the person: at most one draft each.
CREATE TABLE "personal_emoji_drafts" (
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personal_emoji_drafts_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "personal_emoji_drafts_source_check" CHECK ("source" IN ('text', 'photo')),
    CONSTRAINT "personal_emoji_drafts_bytes_check" CHECK (octet_length("bytes") BETWEEN 1 AND 307200)
);

-- "id" is the "callId" of the call. "requestDigest" is a lowercase hexadecimal SHA-256, never what was sent.
CREATE TABLE "personal_emoji_attempts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "monthStart" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "token" TEXT,
    "savedAt" TIMESTAMP(3),

    CONSTRAINT "personal_emoji_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "personal_emoji_attempts_digest_check" CHECK ("requestDigest" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "personal_emoji_attempts_month_check" CHECK ("monthStart" = date_trunc('month', "monthStart")),
    CONSTRAINT "personal_emoji_attempts_outcome_check" CHECK ("outcome" IN ('running', 'stored', 'failed', 'not_billed'))
);

-- The lasting record: one row per picture call of any route. It has no key to a user, so deleting an account never
-- frees money that was spent. "ownerHash" is the lowercase hexadecimal SHA-256 of the id of the account.
CREATE TABLE "image_ai_calls" (
    "callId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "monthStart" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "reservedMicroUsd" BIGINT NOT NULL,
    "recordedMicroUsd" BIGINT,
    "state" TEXT NOT NULL,
    "ownerHash" TEXT,
    "accountDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "image_ai_calls_pkey" PRIMARY KEY ("callId"),
    CONSTRAINT "image_ai_calls_month_check" CHECK ("monthStart" = date_trunc('month', "monthStart")),
    CONSTRAINT "image_ai_calls_kind_check" CHECK ("kind" IN ('personal', 'other')),
    CONSTRAINT "image_ai_calls_state_check" CHECK ("state" IN ('open', 'settled', 'unknown', 'cancelled')),
    CONSTRAINT "image_ai_calls_not_negative_check" CHECK ("reservedMicroUsd" >= 0 AND "recordedMicroUsd" >= 0),
    -- What each state records: nothing yet, the full reservation, nothing was sent; "settled" has any proven cost.
    CONSTRAINT "image_ai_calls_open_check" CHECK (("state" = 'open') = ("recordedMicroUsd" IS NULL)),
    CONSTRAINT "image_ai_calls_unknown_check" CHECK ("state" <> 'unknown' OR "recordedMicroUsd" = "reservedMicroUsd"),
    CONSTRAINT "image_ai_calls_cancelled_check" CHECK ("state" <> 'cancelled' OR "recordedMicroUsd" = 0),
    CONSTRAINT "image_ai_calls_owner_check" CHECK (("kind" = 'personal') = ("ownerHash" IS NOT NULL)),
    CONSTRAINT "image_ai_calls_deleted_check" CHECK ("kind" = 'personal' OR NOT "accountDeleted")
);

-- One row for the whole site: which picture call runs and until when, from when picture calls are accepted, whether
-- a writer must name itself, and the one database in which paid AI is allowed.
CREATE TABLE "image_ai_call_place" (
    "id" INTEGER NOT NULL,
    "callId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "acceptFrom" TIMESTAMP(3),
    "fenced" BOOLEAN NOT NULL DEFAULT false,
    "openedFor" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "image_ai_call_place_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "image_ai_call_place_one_row_check" CHECK ("id" = 1),
    CONSTRAINT "image_ai_call_place_call_check" CHECK (("callId" IS NULL) = ("expiresAt" IS NULL))
);

CREATE UNIQUE INDEX "personal_emojis_productId_key" ON "personal_emojis"("productId");
CREATE INDEX "personal_emojis_userId_idx" ON "personal_emojis"("userId");
CREATE UNIQUE INDEX "personal_emoji_drafts_token_key" ON "personal_emoji_drafts"("token");
CREATE INDEX "personal_emoji_drafts_expiresAt_idx" ON "personal_emoji_drafts"("expiresAt");
CREATE INDEX "personal_emoji_attempts_userId_monthStart_idx" ON "personal_emoji_attempts"("userId", "monthStart");
CREATE UNIQUE INDEX "image_ai_calls_number_key" ON "image_ai_calls"("number");
CREATE INDEX "image_ai_calls_monthStart_kind_idx" ON "image_ai_calls"("monthStart", "kind");

-- About all functions below. The empty search_path makes PostgreSQL refuse a name without its schema, whoever calls:
-- pg_restore runs with an empty one too. Two of them are SECURITY DEFINER, because an existing table calls them: the role
-- of the site may have no right to the new tables, and its reservations and deletions of accounts must go on.

-- The identity of the database this runs in: the cluster, the database, and on Neon the branch (empty elsewhere).
-- A copy restored anywhere else has another one.
CREATE FUNCTION ai_database_identity() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system())
        || '/' || (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
        || '/' || COALESCE(pg_catalog.current_setting('neon.timeline_id', true), '');
$$;

-- "ownerHash" of an account.
CREATE FUNCTION image_ai_owner_hash(user_id text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(user_id, 'UTF8')), 'hex');
$$;

-- The row of the place is there forever, and the fence is never taken away.
CREATE FUNCTION guard_image_ai_call_place() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
        RAISE EXCEPTION 'the place of picture calls is never deleted' USING ERRCODE = '23514';
    END IF;
    IF OLD."fenced" AND NOT NEW."fenced" THEN
        RAISE EXCEPTION 'the fence of paid AI is never taken away' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER guard_image_ai_call_place
BEFORE UPDATE OR DELETE ON image_ai_call_place
FOR EACH ROW EXECUTE FUNCTION guard_image_ai_call_place();
CREATE TRIGGER guard_image_ai_call_place_truncate
BEFORE TRUNCATE ON image_ai_call_place
FOR EACH STATEMENT EXECUTE FUNCTION guard_image_ai_call_place();

-- The steps of one row of the record. The amounts of each state are in the CHECKs above.
CREATE FUNCTION guard_image_ai_call() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
        RAISE EXCEPTION 'a picture call is never deleted from the record' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW."state" <> 'open' OR NEW."accountDeleted" OR NEW."finishedAt" IS NOT NULL THEN
            RAISE EXCEPTION 'a picture call begins as open' USING ERRCODE = '23514';
        END IF;
        -- No gap, without a lock: a writer that does not see the uncommitted number of another one asks for the same
        -- number and waits at the unique index; a higher number is refused here.
        IF NEW."number" <> (SELECT COALESCE(max("number"), 0) + 1 FROM public.image_ai_calls) THEN
            RAISE EXCEPTION 'the numbers of picture calls have no gap: % is not the next one', NEW."number"
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF (NEW."callId", NEW."number", NEW."monthStart", NEW."kind", NEW."reservedMicroUsd", NEW."ownerHash", NEW."createdAt")
       IS DISTINCT FROM
       (OLD."callId", OLD."number", OLD."monthStart", OLD."kind", OLD."reservedMicroUsd", OLD."ownerHash", OLD."createdAt") THEN
        RAISE EXCEPTION 'what a picture call was taken with never changes' USING ERRCODE = '23514';
    END IF;

    -- Written so that a comparison with null refuses.
    IF (NEW."state", NEW."recordedMicroUsd", NEW."finishedAt")
       IS DISTINCT FROM (OLD."state", OLD."recordedMicroUsd", OLD."finishedAt")
       AND ((OLD."state" = 'open' AND NEW."state" <> 'open')
            OR (OLD."state" IN ('settled', 'unknown') AND NEW."state" = 'settled'
                AND NEW."recordedMicroUsd" > OLD."recordedMicroUsd")) IS NOT TRUE THEN
        RAISE EXCEPTION 'a picture call cannot go from % to % this way', OLD."state", NEW."state"
            USING ERRCODE = '23514';
    END IF;

    IF NEW."accountDeleted" <> OLD."accountDeleted" THEN
        IF OLD."accountDeleted" THEN
            RAISE EXCEPTION 'the mark of a deleted account is never taken away' USING ERRCODE = '23514';
        END IF;
        -- A mark set by hand is checked against every account. At depth 2 the update comes from
        -- handle_personal_emoji_attempt_deletion, which has just looked for the one account by its id.
        IF pg_catalog.pg_trigger_depth() < 2 AND EXISTS (SELECT FROM public.users WHERE public.image_ai_owner_hash(id) = NEW."ownerHash") THEN
            RAISE EXCEPTION 'the account of this picture call exists' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER guard_image_ai_call
BEFORE INSERT OR UPDATE OR DELETE ON image_ai_calls
FOR EACH ROW EXECUTE FUNCTION guard_image_ai_call();
CREATE TRIGGER guard_image_ai_call_truncate
BEFORE TRUNCATE ON image_ai_calls
FOR EACH STATEMENT EXECUTE FUNCTION guard_image_ai_call();

-- At the end of the transaction, so that the two rows can be written in any order: a personal call and its attempt
-- exist together and belong to one account, which the check of the attempt compares. Afterwards none of the two can lose
-- the other, see the guards.
CREATE FUNCTION check_personal_image_ai_call() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_TABLE_NAME = 'image_ai_calls' THEN
        IF EXISTS (SELECT FROM public.image_ai_calls c
                   WHERE c."callId" = NEW."callId" AND NOT c."accountDeleted" AND NOT EXISTS (
                       SELECT FROM public.personal_emoji_attempts a WHERE a.id = c."callId")) THEN
            RAISE EXCEPTION 'a personal picture call needs its attempt' USING ERRCODE = '23514';
        END IF;
    ELSIF NOT EXISTS (SELECT FROM public.image_ai_calls c
                      WHERE c."callId" = NEW.id AND c."ownerHash" = public.image_ai_owner_hash(NEW."userId")) THEN
        RAISE EXCEPTION 'an attempt needs the personal picture call of its account' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER check_personal_image_ai_call
AFTER INSERT ON image_ai_calls
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW."kind" = 'personal')
EXECUTE FUNCTION check_personal_image_ai_call();
CREATE CONSTRAINT TRIGGER check_personal_emoji_attempt
AFTER INSERT ON personal_emoji_attempts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_personal_image_ai_call();

-- An attempt stays with its call and its account.
CREATE FUNCTION guard_personal_emoji_attempt() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        -- Row triggers do not see it, also when it comes by TRUNCATE users CASCADE. An empty table may be truncated.
        IF EXISTS (SELECT FROM public.personal_emoji_attempts) THEN
            RAISE EXCEPTION 'the attempts of accounts are never truncated' USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
    END IF;
    IF NEW.id <> OLD.id OR NEW."userId" <> OLD."userId" THEN
        RAISE EXCEPTION 'the call and the account of an attempt never change' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER guard_personal_emoji_attempt
BEFORE UPDATE ON personal_emoji_attempts
FOR EACH ROW EXECUTE FUNCTION guard_personal_emoji_attempt();
CREATE TRIGGER guard_personal_emoji_attempt_truncate
BEFORE TRUNCATE ON personal_emoji_attempts
FOR EACH STATEMENT EXECUTE FUNCTION guard_personal_emoji_attempt();

-- At the end of the transaction, whatever deleted the row: an attempt goes only with its account, and then the record
-- says so.
CREATE FUNCTION handle_personal_emoji_attempt_deletion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF EXISTS (SELECT FROM public.users WHERE id = OLD."userId") THEN
        RAISE EXCEPTION 'an attempt is deleted only with its account' USING ERRCODE = '23514';
    END IF;
    UPDATE public.image_ai_calls SET "accountDeleted" = true
    WHERE "callId" = OLD.id AND "ownerHash" = public.image_ai_owner_hash(OLD."userId");
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER handle_personal_emoji_attempt_deletion
AFTER DELETE ON personal_emoji_attempts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION handle_personal_emoji_attempt_deletion();

-- A month has at least the recorded amounts of its picture calls as spent. The row of the month is locked first, so of
-- two transactions the second sees what the first has committed. That needs READ COMMITTED: a higher level keeps an
-- old view, so it is refused.
CREATE FUNCTION check_ai_month_covers_picture_calls(month timestamp) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    spent bigint;
    recorded numeric;
BEGIN
    IF pg_catalog.current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
        RAISE EXCEPTION 'the account of paid AI is written only in READ COMMITTED' USING ERRCODE = '23514';
    END IF;
    SELECT "spentMicroUsd" INTO spent FROM public.ai_monthly_budgets WHERE "monthStart" = month FOR UPDATE;
    SELECT COALESCE(sum("recordedMicroUsd"), 0) INTO recorded FROM public.image_ai_calls WHERE "monthStart" = month;
    IF recorded > COALESCE(spent, 0) THEN
        RAISE EXCEPTION 'the month has less spent than its picture calls' USING ERRCODE = '23514';
    END IF;
END;
$$;

CREATE FUNCTION check_image_ai_call_month() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    PERFORM public.check_ai_month_covers_picture_calls(NEW."monthStart");
    RETURN NULL;
END;
$$;

-- At the end of the transaction, because the record is written before the month.
CREATE CONSTRAINT TRIGGER check_image_ai_call_month
AFTER UPDATE ON image_ai_calls
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW."recordedMicroUsd" IS DISTINCT FROM OLD."recordedMicroUsd" AND NEW."recordedMicroUsd" > 0)
EXECUTE FUNCTION check_image_ai_call_month();

-- Every paid AI call of every version first raises a reservation here. A rise passes only in the database that the
-- place names, and once the place is fenced only in a transaction that has set clickmoji.ai_writer, with SET LOCAL or
-- set_config(..., true); a reused connection then reads an empty string, not NULL. Neither is an authorization.
-- AFTER, not BEFORE: an INSERT ... ON CONFLICT DO UPDATE is then judged once, by what it really did.
CREATE FUNCTION guard_ai_monthly_budget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    place public.image_ai_call_place%ROWTYPE;
    same_month boolean := false;
    reserved_before bigint := 0;
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        IF EXISTS (SELECT FROM public.image_ai_calls WHERE "recordedMicroUsd" > 0) THEN
            RAISE EXCEPTION 'the months of recorded picture calls are never truncated' USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        same_month := NEW."monthStart" = OLD."monthStart";
        IF same_month THEN
            reserved_before := OLD."reservedMicroUsd";
        END IF;
    END IF;

    IF TG_OP <> 'DELETE' AND NEW."reservedMicroUsd" > reserved_before THEN
        -- A higher level could miss a place that was closed or fenced since the transaction began.
        IF pg_catalog.current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
            RAISE EXCEPTION 'the account of paid AI is written only in READ COMMITTED' USING ERRCODE = '23514';
        END IF;
        -- No row, no name or another name: refused.
        SELECT * INTO place FROM public.image_ai_call_place WHERE id = 1;
        IF (place."openedFor" = public.ai_database_identity()) IS NOT TRUE THEN
            RAISE EXCEPTION 'paid AI is not opened for this database' USING ERRCODE = '23514';
        END IF;
        IF place."fenced" AND COALESCE(pg_catalog.current_setting('clickmoji.ai_writer', true), '') = '' THEN
            RAISE EXCEPTION 'paid AI is closed for a writer that does not record its calls' USING ERRCODE = '23514';
        END IF;
    END IF;

    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (NOT same_month OR NEW."spentMicroUsd" < OLD."spentMicroUsd")) THEN
        PERFORM public.check_ai_month_covers_picture_calls(OLD."monthStart");
    END IF;
    RETURN NULL;
END;
$$;

-- Picture calls are not accepted; everything else goes on as before in this database.
INSERT INTO "image_ai_call_place" ("id", "openedFor") VALUES (1, ai_database_identity());

-- From here on existing tables are locked.
ALTER TABLE "personal_emojis" ADD CONSTRAINT "personal_emojis_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "personal_emoji_drafts" ADD CONSTRAINT "personal_emoji_drafts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "personal_emoji_attempts" ADD CONSTRAINT "personal_emoji_attempts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "personal_emojis" ADD CONSTRAINT "personal_emojis_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TRIGGER guard_ai_monthly_budget
AFTER INSERT OR UPDATE OR DELETE ON ai_monthly_budgets
FOR EACH ROW EXECUTE FUNCTION guard_ai_monthly_budget();
CREATE TRIGGER guard_ai_monthly_budget_truncate
BEFORE TRUNCATE ON ai_monthly_budgets
FOR EACH STATEMENT EXECUTE FUNCTION guard_ai_monthly_budget();

COMMIT;
