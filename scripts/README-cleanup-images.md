# UploadThing Image Cleanup

The admin delete API and both cleanup commands share a PostgreSQL deletion protocol. Apply the
`guard_stored_image_deletion` migration before deploying them. Use the same database and UploadThing
app for catalog writes and deletion commands.

Before calling storage, deletion takes the exclusive guard row (the `stored_image_files` row with
the empty key), then rechecks references in PostgreSQL. A stored URL that commits first keeps its
file. Writers hold the guard while they commit, so the recheck sees every committed reference.
Once the claim commits, database triggers reject a new URL that names a pending or deleted key, in
any spelling (scheme, host, dot segments, escapes), while the deletion is pending and after it
succeeds. A stale `REPEATABLE READ` writer fails on the guard. This also covers imports and other
direct writes to the catalog tables.

The reference set is read in PostgreSQL (`stored_image_reference_sources`): every product, variant,
history snapshot, category and library picture, including all entries in `localizedImages` (whatever
the language), and the legacy English columns (`imageUrlEn`, `productImageUrlEn`). Category pictures
count regardless of `isCustom`. The matching is by key text, so a CDN alias or a query string refers
to the same file when it contains the same key. Unicode emoji and user avatars are outside this
cleanup.

## Preview

```bash
npm run db:files:dry
```

The preview lists the files to claim, the kept files with the reason for each, the opaque references
that were skipped, and the pending deletion retries. It makes no changes to the database or storage.
A real run checks the references again under the guard, because they can change after the preview.

## Delete unused images

Confirm that `DATABASE_URL` and `UPLOADTHING_TOKEN` point to the intended environment.

```bash
npm run db:files
```

`npx tsx scripts/db-files.ts --help` prints the usage and exits with status 0 without connecting to
the database or to storage.

The orphan command uses the same protocol and waits five seconds before claiming files. Both
commands accept `--dry-run`. A real run does, in this order:

1. Retries the pending deletions from earlier runs, whether or not the listing succeeds.
2. Lists the UploadThing files page by page. A page that fails, stalls, or reports more files with
   none attached is an incomplete listing: the command reports it and claims no unused file.
3. Claims the unused files. A file is claimed only when no stored URL names it, its status is
   `Uploaded`, its upload time is a valid timestamp at least 24 hours old
   (`UNATTACHED_UPLOAD_MIN_AGE_MS`; a picture is stored before the library entry or category that
   uses it is saved), and its key is claimable: at least 16 characters of the storage alphabet. Any
   other file is kept, and the report says why.

If storage fails, the key stays pending and the command exits with an error. Rerun the command, or
repeat the admin delete, to retry; a retry is idempotent. A retry also runs when the storage listing
no longer shows the file.

```bash
npx tsx scripts/db-files.ts cleanup-orphaned-files
```

Deletion is permanent. Pending and completed rows prevent stale URLs from being attached. To use the
picture again, upload it as a new file.

The admin delete accepts only a picture on the catalogue UploadThing hosts (`utfs.io` and
`3kv5vvupx6.ufs.sh`), with a key that passes the same claim check, and refuses any other URL before
a claim. It answers 409 only when a stored URL names the file.

## Opaque picture URLs (AGE-1472)

A picture URL is canonical when it is `https://utfs.io/f/<key>` or `https://3kv5vvupx6.ufs.sh/f/<key>`,
with the default port `:443` or none, an empty query (a bare `?` or none), and a key that starts with a
letter or digit. Every other non-empty picture URL is opaque. The canonical rule is the same in the
database (`stored_image_canonical_key`) and in the application (`canonicalStoredImageKey`).

What an opaque URL does:

- It is **accepted** on write, before and after a file is removed. The guard refuses only a URL that
  names a pending or deleted key.
- It is **never used to choose a file** for deletion. Files are only chosen from the UploadThing
  listing or from the admin request, and the admin request must be a catalogue URL.
- It **does not block** the deletion of another file.
- It **protects** a file only when its text literally contains that file's key.
- It is **reported, not resolved**. Both the preview and a real run list each skipped record by table,
  record id and column (for example `products <id> localizedImages.unrecognized`). The URL text is
  never printed. A dictionary entry under a language other than `ru` or `en` is reported as
  `localizedImages.unrecognized`, because its key may itself hold a URL or a token.

### Deliberate boundary

A redirect behind an opaque URL is not followed, and no network request is made to resolve it. A
stored opaque URL that redirects to a file whose key it does not contain does not protect that file.
Deleting such a file is therefore possible. This is accepted: the catalogue import (AGE-1465) stores
external picture URLs as given, and the cleanup must not depend on network resolution. To make a file
safe from this, store its canonical URL, or remove the opaque record before the cleanup.
