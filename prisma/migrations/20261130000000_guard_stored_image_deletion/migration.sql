BEGIN;
-- Each CREATE TRIGGER holds its table's lock until COMMIT. A busy table fails within 5 seconds
-- instead of blocking writes to the tables before it while the migration waits.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

CREATE TYPE "StoredImageFileState" AS ENUM ('active', 'pending', 'deleted');

-- A row per storage key that a deletion has claimed. The row with the empty key is the guard:
-- every writer of a picture column takes FOR SHARE on it, and every deletion claim updates it
-- before it reads the references, so the claim sees each committed writer and each writer
-- started after the claim sees the tombstone. A stale REPEATABLE READ writer fails on the guard.
CREATE TABLE "stored_image_files" (
    "key" TEXT PRIMARY KEY,
    "state" "StoredImageFileState" NOT NULL DEFAULT 'active'
);

INSERT INTO "stored_image_files" ("key", "state") VALUES ('', 'active');

-- The text a browser or CDN may resolve a URL to, so a file key is found wherever it is spelled:
-- tab and line breaks are dropped and ASCII %XX escapes (0x21-0x7E) are decoded. The application
-- computes the same text (src/lib/services/stored-image-references.ts) and both sides use plain
-- substring matching, so no URL parser can disagree about which file a URL names.
CREATE FUNCTION stored_image_url_text(url text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT string_agg(
        CASE WHEN parts.token[1] ~ '^%[0-9A-Fa-f]{2}$'
                  AND get_byte(decode(substring(parts.token[1] FROM 2), 'hex'), 0) BETWEEN 33 AND 126
             THEN chr(get_byte(decode(substring(parts.token[1] FROM 2), 'hex'), 0))
             ELSE parts.token[1]
        END, '' ORDER BY parts.position)
    FROM regexp_matches(translate(url, E'\t\n\r', ''), '(%[0-9A-Fa-f]{2}|.)', 'g')
        WITH ORDINALITY AS parts(token, position);
$$;

CREATE FUNCTION stored_image_reference_urls(row_data jsonb) RETURNS SETOF text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT url
    FROM (
        VALUES (row_data->>'imageUrl'), (row_data->>'imageUrlEn'),
               (row_data->>'productImageUrl'), (row_data->>'productImageUrlEn')
        UNION ALL
        SELECT value #>> '{}'
        FROM jsonb_each(
            CASE WHEN jsonb_typeof(row_data->'localizedImages') = 'object'
                THEN row_data->'localizedImages' ELSE '{}'::jsonb END
        )
        WHERE jsonb_typeof(value) = 'string'
    ) AS urls(url)
    WHERE url IS NOT NULL;
$$;

CREATE FUNCTION guard_stored_image_references() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    old_row jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
    new_url text;
    tombstone_key text;
BEGIN
    -- Only a write that adds a URL can create a live reference to a removed file. A write that
    -- adds none (for example, a shopping list that loses items, or a row with no picture) does not
    -- wait behind a deletion claim's reference scan.
    IF NOT EXISTS (
        SELECT 1 FROM (
            SELECT stored_image_reference_urls(to_jsonb(NEW))
            EXCEPT SELECT stored_image_reference_urls(old_row)
        ) AS added(url)
    ) THEN
        RETURN NEW;
    END IF;

    -- Wait for a running deletion claim, or make a REPEATABLE READ snapshot that predates it fail.
    PERFORM FROM stored_image_files WHERE key = '' FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'stored image guard is missing' USING ERRCODE = '23514';
    END IF;

    FOR new_url IN
        SELECT stored_image_reference_urls(to_jsonb(NEW))
        EXCEPT SELECT stored_image_reference_urls(old_row)
        ORDER BY 1
    LOOP
        SELECT key INTO tombstone_key
        FROM stored_image_files
        WHERE state <> 'active' AND key <> ''
          AND position(key IN stored_image_url_text(new_url)) > 0
        ORDER BY key
        LIMIT 1;
        IF FOUND THEN
            RAISE EXCEPTION 'stored image is unavailable: %', tombstone_key USING ERRCODE = '23514';
        END IF;
    END LOOP;
    RETURN NEW;
END;
$$;

CREATE TRIGGER guard_stored_image_references
AFTER INSERT OR UPDATE OF "imageUrl", "imageUrlEn", "localizedImages" ON products
FOR EACH ROW EXECUTE FUNCTION guard_stored_image_references();

CREATE TRIGGER guard_stored_image_references
AFTER INSERT OR UPDATE OF "imageUrl", "imageUrlEn", "localizedImages" ON product_variants
FOR EACH ROW EXECUTE FUNCTION guard_stored_image_references();

CREATE TRIGGER guard_stored_image_references
AFTER INSERT OR UPDATE OF "productImageUrl", "productImageUrlEn", "localizedImages" ON list_history_items
FOR EACH ROW EXECUTE FUNCTION guard_stored_image_references();

CREATE TRIGGER guard_stored_image_references
AFTER INSERT OR UPDATE OF "imageUrl" ON categories
FOR EACH ROW EXECUTE FUNCTION guard_stored_image_references();

CREATE TRIGGER guard_stored_image_references
AFTER INSERT OR UPDATE OF "imageUrl" ON emoji_library_items
FOR EACH ROW EXECUTE FUNCTION guard_stored_image_references();

COMMIT;
