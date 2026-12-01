import { Prisma, type PrismaClient } from '@prisma/client';

// The picture references of the UploadThing cleanup (AGE-1472). The reference set itself lives in
// PostgreSQL (`stored_image_reference_sources`, migration 20261130000000): every picture URL of a
// product, a variant, a history snapshot, a category and a library item, the legacy English columns
// included, and every dictionary entry whatever its language. Matching happens there too, so no URL
// leaves the database to be judged in Node. This module holds the matching rules that both sides
// must agree on, and the queries that use them.
//
// A URL names a file in one way only: its canonical key (canonicalStoredImageKey) is equal to the file
// key. Nothing searches for a key inside a URL. A URL that is not canonical is opaque: it names no
// file, so it never protects one and never blocks a write or a deletion of another file.

type SqlClient = Pick<PrismaClient, '$queryRaw'>;

// The text a browser or CDN may resolve a URL to. Must stay identical to stored_image_url_text()
// in the guard migration, so both sides normalize a URL the same way before its key is read.
export function storedImageUrlText(url: string): string {
  return url.replace(/[\t\n\r]/g, '').replace(/%([0-9A-Fa-f]{2})/g, (encoded, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return code >= 33 && code <= 126 ? String.fromCharCode(code) : encoded;
  });
}

// The canonical storage URL: https on one of the two UploadThing picture hosts (the documented
// aliases, in lower case), the default port `:443` or none, a `/f/<key>` path whose key starts with a
// letter or digit, and an optional empty query `?`. It is read from the normalized URL text. Any other
// URL is opaque. Must stay identical to stored_image_canonical_key() in the guard migration.
const CANONICAL_STORAGE_URL =
  /^https:\/\/(?:utfs\.io|3kv5vvupx6\.ufs\.sh)(?::443)?\/f\/([A-Za-z0-9][A-Za-z0-9._~-]*)\??$/;

export function canonicalStoredImageKey(url: string): string | null {
  return CANONICAL_STORAGE_URL.exec(storedImageUrlText(url))?.[1] ?? null;
}

// The canonical URL of a storage key on the primary UploadThing host. Used to validate a key by
// construction: a key is claimable only when its own canonical URL reads back as that same key.
export function canonicalStoredImageUrl(key: string): string {
  return `https://utfs.io/f/${key}`;
}

// The shortest key a claim may delete. UploadThing keys are long; a short key is refused as a guard
// against a claim of an unrelated file that a mistaken or hand-typed key would name.
export const MIN_STORED_FILE_KEY_LENGTH = 16;

// The claim boundary: a key of the storage alphabet, at least the minimum length, that is its own
// canonical key. Every entry point (the admin route, the cleanup listing) passes its keys through here.
export function isClaimableStoredFileKey(key: string): boolean {
  return (
    key.length >= MIN_STORED_FILE_KEY_LENGTH &&
    canonicalStoredImageKey(canonicalStoredImageUrl(key)) === key
  );
}

// The stored URLs that the claim cannot resolve to a file key: the record, the column and the source
// (`localizedImages.ru`, `localizedImages.unrecognized`, ...). The URL text is never part of it.
export type OpaqueReference = { table: string; rowId: string; column: string };

// The candidate keys that some stored canonical URL names. A named key is in use; no other key is judged.
export async function namedStoredFileKeys(db: SqlClient, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await db.$queryRaw<Array<{ key: string }>>`
    SELECT key FROM stored_image_named_keys(ARRAY[${Prisma.join(keys)}]::text[]) AS key
  `;
  return new Set(rows.map((row) => row.key));
}

// Every record that stores an opaque picture URL, by table, record id and column.
export async function opaqueStoredImageReferences(db: SqlClient): Promise<OpaqueReference[]> {
  const rows = await db.$queryRaw<
    Array<{ source_table: string; row_id: string; column_name: string }>
  >`
    SELECT source_table, row_id, column_name FROM stored_image_opaque_references()
  `;
  return rows.map((row) => ({
    table: row.source_table,
    rowId: row.row_id,
    column: row.column_name,
  }));
}
