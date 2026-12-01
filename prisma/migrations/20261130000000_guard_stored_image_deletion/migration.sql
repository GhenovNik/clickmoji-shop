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

-- The decoded character of one %XX escape, only when it is an unreserved character (RFC 3986 section 2.3:
-- ALPHA, DIGIT, `-`, `.`, `_`, `~`). Any other escape, and any token that is not an escape, yields NULL.
CREATE FUNCTION stored_image_decoded_escape(token text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN escape.b IN (45, 46, 95, 126) OR escape.b BETWEEN 48 AND 57
                  OR escape.b BETWEEN 65 AND 90 OR escape.b BETWEEN 97 AND 122
             THEN chr(escape.b) END
    FROM (SELECT get_byte(decode(substring(token FROM 2), 'hex'), 0) AS b
          WHERE token ~ '^%[0-9A-Fa-f]{2}$') AS escape;
$$;

-- The text a browser or CDN may resolve a URL to, without its query or fragment. Tab and line breaks are
-- dropped; the query and the fragment are cut at the first literal `?` or `#`, before any decoding, so an
-- encoded delimiter stays in the path; then only the escapes of unreserved characters are decoded. Every
-- other escape stays as written, so an encoded `/`, `?` or `#` never makes a path canonical. The
-- application computes the same text (storedImageUrlText in src/lib/services/stored-image-references.ts),
-- so both sides normalize a URL identically.
CREATE FUNCTION stored_image_url_text(url text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT COALESCE(string_agg(
        COALESCE(stored_image_decoded_escape(parts.token[1]), parts.token[1]), '' ORDER BY parts.position), '')
    FROM regexp_matches(
            substring(translate(url, E'\t\n\r', '') FROM '^[^?#]*'), '(%[0-9A-Fa-f]{2}|.)', 'g')
        WITH ORDINALITY AS parts(token, position);
$$;

-- The one extractor of a file key from a picture URL, shared by the guard, the reference set, the
-- claim and the report. It reads the normalized URL text (stored_image_url_text, which has no query and
-- no fragment), then accepts only the canonical storage URL: https on one of the two UploadThing picture
-- hosts (the documented aliases, in any letter case), the default port `:443` or none, and a `/f/<key>`
-- path whose key starts with a letter or digit and keeps its case. A signed URL (any query or fragment)
-- names the same file. Any other URL is opaque (NULL): another scheme, userinfo, another port, a nested
-- path, another host, or an encoded delimiter. A key is compared by equality only, never searched for in
-- a URL. Must stay identical to canonicalStoredImageKey() in stored-image-references.ts.
CREATE FUNCTION stored_image_canonical_key(url text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN lower(parsed.m[1]) IN ('utfs.io', '3kv5vvupx6.ufs.sh') THEN parsed.m[2] END
    FROM (
        SELECT regexp_match(stored_image_url_text(url),
            '^https://([A-Za-z0-9.-]+)(?::443)?/f/([A-Za-z0-9][A-Za-z0-9._~-]*)$') AS m
    ) AS parsed;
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

-- An ordinary write is refused only when the URL it adds is canonical and names a file that is pending or
-- deleted. An opaque URL is accepted in every case: it cannot be proven to name a file, so it neither
-- refuses a write nor decides a deletion (see stored_image_opaque_references).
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
        -- Equality on the canonical key: an opaque URL has no key and matches nothing, and a canonical
        -- URL of a longer key never matches a shorter tombstone.
        SELECT key INTO tombstone_key
        FROM stored_image_files
        WHERE state <> 'active' AND key <> ''
          AND key = stored_image_canonical_key(new_url)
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

-- Every picture URL of one row with its column. A picture dictionary entry is named by its language
-- (`localizedImages.ru`, `localizedImages.en`) or `localizedImages.unrecognized`, so a key that holds a
-- URL or a token is never reported. Reads by name, so a dropped legacy column only empties its value.
CREATE FUNCTION stored_image_row_references(row_data jsonb)
RETURNS TABLE (column_name text, url text)
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT refs.column_name, refs.url
    FROM (
        VALUES ('imageUrl'::text, row_data->>'imageUrl'),
               ('imageUrlEn'::text, row_data->>'imageUrlEn'),
               ('productImageUrl'::text, row_data->>'productImageUrl'),
               ('productImageUrlEn'::text, row_data->>'productImageUrlEn')
        UNION ALL
        SELECT 'localizedImages.' || CASE WHEN entry.key IN ('ru', 'en') THEN entry.key ELSE 'unrecognized' END,
               entry.value #>> '{}'
        FROM jsonb_each(
            CASE WHEN jsonb_typeof(row_data->'localizedImages') = 'object'
                THEN row_data->'localizedImages' ELSE '{}'::jsonb END
        ) AS entry(key, value)
        WHERE jsonb_typeof(entry.value) = 'string'
    ) AS refs(column_name, url)
    WHERE refs.url IS NOT NULL AND refs.url <> '';
$$;

-- Every stored picture URL of every table the guard covers, with its record and column. This is the
-- reference set of a deletion claim and of the cleanup report: the current columns, the legacy English
-- columns (imageUrlEn, productImageUrlEn) and every dictionary entry, whatever its language.
CREATE FUNCTION stored_image_reference_sources()
RETURNS TABLE (source_table text, row_id text, column_name text, url text)
LANGUAGE sql STABLE AS $$
    SELECT 'products'::text, r.id, refs.column_name, refs.url
    FROM products AS r CROSS JOIN LATERAL stored_image_row_references(to_jsonb(r)) AS refs
    UNION ALL
    SELECT 'product_variants', r.id, refs.column_name, refs.url
    FROM product_variants AS r CROSS JOIN LATERAL stored_image_row_references(to_jsonb(r)) AS refs
    UNION ALL
    SELECT 'list_history_items', r.id, refs.column_name, refs.url
    FROM list_history_items AS r CROSS JOIN LATERAL stored_image_row_references(to_jsonb(r)) AS refs
    UNION ALL
    SELECT 'categories', r.id, refs.column_name, refs.url
    FROM categories AS r CROSS JOIN LATERAL stored_image_row_references(to_jsonb(r)) AS refs
    UNION ALL
    SELECT 'emoji_library_items', r.id, refs.column_name, refs.url
    FROM emoji_library_items AS r CROSS JOIN LATERAL stored_image_row_references(to_jsonb(r)) AS refs;
$$;

-- The candidate keys that some stored URL names as a canonical storage URL (equality on the shared
-- extractor, the same rule as the trigger). A key that is named is in use. Opaque URLs name no key here.
-- The key of every reference is computed once, not once per candidate.
CREATE FUNCTION stored_image_named_keys(candidates text[]) RETURNS SETOF text
LANGUAGE sql STABLE AS $$
    WITH named AS MATERIALIZED (
        SELECT DISTINCT stored_image_canonical_key(s.url) AS key
        FROM stored_image_reference_sources() AS s
    )
    SELECT named.key
    FROM named
    WHERE named.key = ANY (candidates);
$$;

-- The records that store an opaque picture URL, by table, record and column only (never the URL). An
-- opaque URL is reported and skipped: it never decides a deletion, never blocks the deletion of any file
-- (not even a key it contains), and is accepted on write, before and after a removal.
CREATE FUNCTION stored_image_opaque_references()
RETURNS TABLE (source_table text, row_id text, column_name text)
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT s.source_table, s.row_id, s.column_name
    FROM stored_image_reference_sources() AS s
    WHERE stored_image_canonical_key(s.url) IS NULL
    ORDER BY 1, 2, 3;
$$;

COMMIT;
