# UploadThing Image Cleanup

The admin delete API and both cleanup commands share a PostgreSQL deletion protocol. Apply the
`guard_stored_image_deletion` migration before deploying them. Use the same database and UploadThing
app for catalog writes and deletion commands.

Before calling storage, deletion takes the exclusive guard row (the `stored_image_files` row with
the empty key), then rechecks references in PostgreSQL. A stored URL that commits first keeps its
file. Writers hold the guard while they commit, so the recheck sees every committed reference.
Once the claim commits, database triggers reject a new URL whose canonical key is a pending or deleted
key, while the deletion is pending and after it succeeds. A canonical URL names its file in every
supported spelling (see below). An opaque URL is accepted. A stale `REPEATABLE READ` writer fails on
the guard. This also covers imports and other direct writes to the catalog tables.

The reference set is read in PostgreSQL (`stored_image_reference_sources`): every product, variant,
history snapshot, category and library picture, including all entries in `localizedImages` (whatever
the language), and the legacy English columns (`imageUrlEn`, `productImageUrlEn`). Category pictures
count regardless of `isCustom`. A file is named only when a stored canonical URL has exactly its key
(equality, never a search inside a URL), so a CDN alias on a picture host, or a bare `?`, refers to
the same file, while a longer key that contains the file's key does not. Unicode emoji and user
avatars are outside this cleanup.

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
`3kv5vvupx6.ufs.sh`) whose canonical key passes the same claim check, and refuses any other URL before
a claim. It answers 409 only when a stored canonical URL names the file.

## Opaque picture URLs (AGE-1472)

The URL text is normalized first, as a browser resolves it: tab and line breaks are dropped and ASCII
`%XX` escapes (0x21-0x7E) are decoded. A picture URL is then canonical when it is
`https://utfs.io/f/<key>` or `https://3kv5vvupx6.ufs.sh/f/<key>`, with the default port `:443` or none,
an empty query (a bare `?` or none), and a key that starts with a letter or digit. Its key is the
canonical key. Every other non-empty picture URL is opaque. The rule is the same in the database
(`stored_image_canonical_key`, with `stored_image_url_text`) and in the application
(`canonicalStoredImageKey`, with `storedImageUrlText`). A storage key is claimable only when its own
canonical URL reads back as that key (`isClaimableStoredFileKey`).

What an opaque URL does:

- It is **accepted** on write, before and after a file is removed, whatever key its text contains.
- It is **never used to choose a file** for deletion. Files are only chosen from the UploadThing
  listing or from the admin request, and the admin request must be a catalogue URL.
- It **does not block** the deletion of any file, and it **protects** none: not even a file whose key
  its query or path contains.
- It is **reported, not resolved**. Both the preview and a real run list each skipped record by table,
  record id and column (for example `products <id> localizedImages.unrecognized`). The URL text is
  never printed. A dictionary entry under a language other than `ru` or `en` is reported as
  `localizedImages.unrecognized`, because its key may itself hold a URL or a token.

### Deliberate boundary

Only a canonical URL proves a reference. A file that is stored under a non-canonical spelling (for
example an upper-case host, a non-default port, or a path that is not `/f/<key>`) is not protected by
that spelling, and deleting it is possible. This is accepted: the catalogue import (AGE-1465) stores
external picture URLs as given, and the cleanup must not depend on network resolution or on searching
URL text. To keep a file safe from this, store its canonical URL, or remove the opaque record before the
cleanup.
