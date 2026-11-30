# UploadThing Image Cleanup

The admin delete API and both cleanup commands share a PostgreSQL deletion protocol. Apply the
`guard_stored_image_deletion` migration before deploying them. Use the same database and UploadThing
app for catalog writes and deletion commands.

Before calling storage, deletion takes the exclusive guard row (the `stored_image_files` row with
the empty key), then rechecks references in PostgreSQL. A reference that commits first keeps the
file. Writers hold the guard while they commit, so the recheck sees every committed reference.
Once the claim commits, database triggers reject any new reference whose URL text contains a
pending or deleted key, in any spelling (scheme, host, dot segments, escapes), while the deletion
is pending and after it succeeds. A stale `REPEATABLE READ` writer fails on the guard. This also
covers imports and other direct writes to the catalog tables.

The check includes every product, variant and history snapshot picture, including all entries in
`localizedImages` and the legacy English columns. It also includes category pictures regardless of
`isCustom` and all emoji library pictures. CDN aliases and URL query strings refer to the same file
when the key is the same. Unicode emoji and user avatars are outside this cleanup.

## Preview

```bash
npm run db:files:dry
```

The preview lists candidates, estimated space and pending deletion retries. It makes no changes to
the database or storage. The delete command checks again because references can change after the
preview.

## Delete unused images

Confirm that `DATABASE_URL` and `UPLOADTHING_TOKEN` point to the intended environment.

```bash
npm run db:files
```

The orphan command uses the same protocol and waits five seconds before claiming files. Both
commands accept `--dry-run`.

The commands read the whole UploadThing listing, page by page, before they delete anything. An
unreferenced file is claimed only when it is finished uploading and was uploaded at least 24 hours
ago (`UNATTACHED_UPLOAD_MIN_AGE_MS`): a picture is stored before the library entry or the category
that uses it is saved, so a younger file may not be attached yet. Younger files are listed as kept.
Pending retries run even when the listing fails; the command then reports the listing error and
exits with an error, so rerun it once the listing works to clean the unused files.

The admin delete accepts only pictures on the catalogue UploadThing hosts (`utfs.io` and the app
host) with a plain key of at least 16 characters, and refuses any other URL before a claim. Pictures
that are reachable only through a redirect are not tracked: the product API stores the picture URL
as given, so a redirect alias can point at a file whose key the stored URL does not contain.
Deleting such a file is not protected until the stored URLs are canonical (open decision).

```bash
npx tsx scripts/db-files.ts cleanup-orphaned-files
```

Deletion is permanent. If storage returns an error or the process stops before it records
success, the key stays pending. Rerun the command or repeat the admin delete to retry, including
when the storage listing no longer shows the file. Pending and completed rows prevent stale URLs
from being attached. To use the picture again, upload it as a new file.
