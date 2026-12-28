# Data Model

Source of truth: `prisma/schema.prisma`.

## Models (summary)

### User

- `id`, `email`, `name`, `image`, `role`
- `image` is the path of a character (`/avatars/<key>.webp`), the address of a Google picture or the path of the own photo
  (`/api/account/photo/<token>`, see `UserAvatarPhoto`). A new row gets a random
  character when no picture is supplied; an older row may be `null` and is not filled (`src/lib/avatars.ts`)
- `password` is stored as a bcrypt hash (created in registration handler)
- `emailVerified` is nullable and used by verification-gated sign-in
- `createdProductsCount` counts private products created by smart-create and confirmed imports, without a lifetime cap
- Relations: `lists`, `favorites`, `histories`, `aiUsage`, `importRequests`, `avatarPhoto`

### EmailVerificationToken

- `email`, `token`, `expiresAt`
- Used by `/api/auth/register`, `/api/auth/verify`, `/api/auth/resend`

### PasswordResetToken

- `email`, `token`, `expiresAt`
- Used by `/api/auth/forgot-password` and `/api/auth/reset-password`

### Category

- `name`, `nameEn`, `emoji`, `isCustom`, `imageUrl`, `order`
- Relations: `products`
- Admin deletion requires an empty category, including personal and family products.

### Product

- `name`, `nameEn`, `emoji`, `isCustom`, `imageUrl`, `isGlobal`, `createdById`, `familyId` (see [Families](#families))
- Relations: `category`, `variants`, `items`, `familyItems`, `favorites`, `historyItems`, `personalEmoji`
- Admin-created products are global; signed-in user smart-created products are scoped through
  `createdById`
- The catalogue administrator edits, moves and deletes only shared products. A private variant, a saved personal
  picture, or a list, family list, favorite or history reference to the product or any variant blocks deletion.
  Removing a referenced shared variant from the form refuses the entire save. In a READ COMMITTED transaction,
  the route locks the category or the product and its shared variants FOR UPDATE before checking references in a
  separate statement. The foreign keys and the deletion rules for customers have not changed.

### ProductVariant

- `name`, `nameEn`, `emoji`
- Relations: `product`, `items`, `familyItems`, `favorites`, `historyItems`
- Used in admin product forms and product selection flows
- `createdById`: the person whose own variant the row is; null is a shared variant. The key deletes an own variant with its
  owner. A person sees the shared variants and their own ones of the products they see; a visitor, a family list and every tool
  of the catalogue see the shared ones only. The rule is written once, in `src/lib/product-visibility.ts`, and
  `src/lib/own-variants-source.test.ts` refuses a query that does not name it
- Nothing sets `createdById` to null: that would show a private name to everybody. A merge of two products moves the own
  variants with their owners
- No answer carries `createdById` of a variant; it becomes the mark `isOwn`
- An own variant has the same name in `name` and `nameEn` (in `nameEs` when it was written in Spanish), no emoji and no picture

### List

- `name`, `isActive`
- Relation: `user`, `items`, `histories`
- At most one active list per user is enforced by the raw SQL partial unique index
  `lists_one_active_per_user_idx`

### ListHistory

- `listName`, `completedAt`
- Relations: `user`, optional `list`, `items`
- Stores snapshots of completed shopping lists

### AiUsageCounter

- Table `ai_usage_counters`, primary key (`userId`, `windowStart`), `count`, `updatedAt`
- One row per user and UTC day that used paid AI; deleted with the user (cascade)
- Written only by `src/lib/ai-quota.ts` through a conditional upsert, so concurrent requests on
  any server instance cannot push `count` past the daily limit
- Rows of past days are not read again and are not cleaned up automatically yet

### OwnProductSaves

- Table `own_product_saves` (AGE-2090, FR-5; migration `20261227000000_add_own_product_saves`), primary key `userId`, so
  one row per person; deleted with the user (cascade)
- `savedAt`: the times of the written changes of own products of that person within the last hour, at most 60; empty by
  default. The database itself does not bound the array
- A time is added, and the ones older than an hour are dropped, by one statement that is the last one of the transaction
  of the write; with 60 times it adds nothing and the write is rolled back (`src/lib/services/own-product-limit.ts`)
- The times are the database clock in UTC. Deletions are not counted

### ImportRequest

- Table `import_requests`, primary key (`userId`, `requestId`): one row per step of "Import list from
  text", deleted with the user (cascade)
- `fingerprint`: hash of the whole content of the step, with the list; for a family list also with the family and the
  `joinedAt` of the member; `written`: what it added and which lines are
  left, committed together with the items and products; `parseStartedAt` and `parse`: the one paid AI
  call and its result; `response`: the final answer; `expiresAt`: 48 hours after creation
- Read and written only by `src/lib/services/import-request-store.ts`; the rules are in
  `docs/ai.md`, "Repeating an import"
- A step into a family list has no other mark and no key to the family. It stays until it expires, and a former member
  gets nothing of it: the right to the list is checked before every answer
- A temporary service copy of what is in the lists: expired rows are deleted by later imports, and
  the table is not part of the account export

### UserAvatarPhoto

- Table `user_avatar_photos`: the own photo of an account, at most 512 × 512 WebP without metadata
- `userId`: primary key, so one row per user; deleted with the user (cascade)
- `token`: unique text; `bytes`: the picture, 1 to 153600 bytes (150 KB), enforced by the database constraint
  `user_avatar_photos_bytes_check`, which Prisma does not know; `updatedAt`. All columns are required
- Rule: `User.image` has the token of this row, or it is a picture that is not a photo; then there is no row. Every
  change of the two is one transaction in `src/lib/avatar-photo.ts` (for an administrator in `/api/users/:userId`) that
  writes the `users` row first; that write is the lock for an upload, a choice and a deletion at the same time
- The token is 256 random bits, new for every upload. The photo is not part of the account export. The owner
  reads it, and with the family lists on also those who are in the same family now ([Families](#families))
- An administrator who replaces or removes the `image` of a user deletes the photo of that user; a change of the name does not
- The verified backup accepts fewer rows here, but not a `User.image` without its row (`docs/ops.md`, "Tables that lose rows
  by design")

### ListHistoryItem

- Snapshot fields for product/category/variant/name/emoji/image
- Keeps historical data even when source products change later
- `productWasOwn` (boolean, `false` by default; migration `20261226000000_add_history_own_product`): the row was about
  a product of the person who owns the history, kept for after that product is deleted and `productId` is empty. Only
  the deletion of an own product in «My products» sets it (`src/lib/services/own-products.ts`). Without this mark,
  history and export keep the purchase but replace the name of a detached product with `—` (AGE-2090)
- `variantWasVisible` (boolean, `false` by default; migration `20261228000000_add_history_variant_proof`): the same
  deletion verified a visible, compatible variant and cleared its `variantId` in that operation. Only when `variantId`
  is null does this mark allow the snapshot's variant name to be shown. A non-null link must pass the live check.
  An earlier `SET NULL` earns no mark. Neither mark implies the other or appears in an API response or export (AGE-2159)
- Relation: `history`

### Item

- `isPurchased`, `note`, `purchasedAt`
- Relation: `list`, `product`, optional `variant`
- Duplicates are allowed to support different notes per item

### Favorite

- `usageCount`
- Unique per `userId + productId`

## Families

Added by the migration `20261224200000_add_family_tables`. All of it is written and read by `src/lib/family/` only, behind
the switch `FAMILY_LISTS_ENABLED` ([ops.md](ops.md#family-lists-the-switch-and-the-rollback-age-2097)).

- `families`: `name`, the open invitation (`inviteHash` unique, `inviteUntil`), `revision`
- `family_members`: primary key `userId`, so a person is in at most one family; `familyId`, `joinedAt`
- `family_lists`: `publishedAt` null is a draft; a list cannot be completed without being published (constraint
  `family_lists_completed_published_check`); `authorId`, `completedById`, `assigneeId` (the buyer chosen when the list was published;
  null is the whole family; not changed later)
- `family_items`: the names of the product and the variant are copies taken when the item was added, so an item stays
  readable without its product; `addedById`, `purchasedById`
- `family_events`: the journal; `subjectId` is the person concerned; no name of a person is stored
- `family_notifications`: one row per recipient, list and event (unique), `list_published` or `list_completed`;
  `readAt`; `data` has the counts of a completed list and ids, never a name; deleted with the membership of the recipient
  and with the list
- `products.familyId`: a product of that family. It is not global and has no `createdById` (constraint
  `products_family_scope_check`). `src/lib/family/products.ts` is the only code that creates, changes or deletes one: a member makes
  it from a family list, its creator may add a picture, any member deletes it

`family_removals`, added by `20261224220000_add_family_removals`, has the marks of allowed deletions of family rows, so that the
backup can tell them from a loss (model `FamilyRemoval`). **Only `src/lib/family/removals.ts` writes it**, in the transaction of the
deletion and before it: a departure of any kind, a deleted list, a removed item, a deleted product. **Only the backup reads it**
([ops.md](ops.md#the-check-of-families-in-the-backup-age-2097)). No code changes or deletes a mark, and the departure trigger writes none.

- `familyId` has no foreign key: a mark stays after its family is deleted
- `number`: the order inside one family, above 0 and unique together with `familyId`. The marks of a family are 1, 2, 3 without a
  gap: the writer takes the next number under the lock of the family. The database does not look for gaps; the backup does
- At most one mark of a family has `familyEnded` true (partial unique index `family_removals_one_ending_per_family_idx`)
- `reason`: `left`, `removed`, `account_deleted`, `list_deleted`, `item_removed` or `product_deleted`; `familyEnded` has no
  default
- `members`, `lists`, `items`, `events`, `notifications`, `products`: how many rows were removed; none is negative and at least
  one is above 0, also when the family ended, because its last member is a removed row
- No name, no title and no id of a person, a list or a product is stored

What the database enforces for every writer:

- **A user who is in a family cannot be deleted** (`family_members.userId` is `ON DELETE RESTRICT`). Delete the membership
  first, then the user, in one transaction. Every other key to `users` becomes null
- **A departure** is a `DELETE` from `family_members`; the trigger `handle_family_departure` does the rest. It closes the
  invitation, increases `revision`, deletes the drafts of that person, clears the person as the buyer of lists that are
  not completed, and writes one event: `member_left`, `member_removed` or `member_account_deleted`. With nobody left it
  deletes the family, its lists, journal and products instead. The transaction-local settings
  `clickmoji.family_departure_actor` (a user id) and `clickmoji.family_departure_reason` (`left`, `removed` or
  `account_deleted`) name the actor and the reason; without them the event is `member_left` with no actor
- **A family product** is inserted, changed or deleted only in a transaction where the setting
  `clickmoji.family_product_write` equals its `familyId`. Set it with `set_config(..., true)` after the membership check;
  it is not an authorization. A delete by a cascade is refused too, so a category with a family product cannot be
  deleted. `familyId` never changes after the insert, and family products have no variants, with the setting too

How the application works with them:

- **Order of the locks**, everywhere: the rows of `users` concerned, `FOR UPDATE`, in the order of their ids; then the
  row of the family; then the membership, the list and the consent are read again in a new statement. A removal locks
  both people. An action on a list locks the row of the person first as well, so a removal and a purchase cannot pass
  each other
- **Consent.** Leaving, a removal and every deletion of a user say what would be lost now (`endsFamily`) and carry a value
  made of it. The action is refused with `CONSENT_REQUIRED` when that value is missing or no longer true
- **Events** are written in the transaction of the action: `list_published`, `list_completed` and others. A draft writes none.
  An event that is missing cannot be made later
- **The journal** (`src/lib/family/journal.ts`) shows the events and writes nothing. The names of products and lists are
  the copies in the event, the names of people are the present ones. `data` never leaves the server as it is
- **Notifications** (`src/lib/family/notifications.ts`) are written by two actions only, in their transaction and under the
  lock of the family. Publishing tells the chosen buyer, or without one all other members; completing tells the author
  and the chosen buyer. Never the person who acts, and only those who are members at that moment. Nothing is made later
  from the state of a list: one published before this code has none for that. The deletion of a list or a member counts
  its notifications in the mark
- **Pictures of people** follow one rule for the members, the lists, the notifications and the journal (`src/lib/family/people.ts`): only
  while the person is in the family. The route of the photo asks for the same (`src/lib/avatar-photo.ts`)
- **Invitation.** Only the SHA-256 of the token is stored. It is valid for 24 hours and for one person
- **Who sees a product** is one rule in `src/lib/product-visibility.ts`, for Prisma and for SQL, and every caller names its scope.
  `{ userId }`: the shared catalogue and the private products of this person. `{ familyId }`, only in a family list: the shared
  catalogue and the products of this family, never a private product, the own ones included. A family scope without an id throws
- **A deleted family product** leaves one mark, one event with its three names, and the items with their stored names and without
  a picture. The file goes only by the reference guards of the storage
- **Every other reader of `products`** excludes the products of families (`familyId: null`, or the scope of a person). `src/lib/family/product-scope.test.ts` fails for a new read without it and names
  the allowed exceptions. The Prisma client of the application leaves `familyId` out of its results

## The account of picture calls

Added by the migration `20261225230000_add_picture_budget` (AGE-2098). `src/lib/image-ai-account.ts` writes the money, the attempts and the
drafts, through the one door of all picture calls ([ai.md](ai.md#the-one-door-of-picture-calls)). `src/lib/personal-emoji.ts` moves a draft
to `personal_emojis`, sets `savedAt` of its attempt and deletes expired drafts. Nothing writes the last three tables while
`PERSONAL_EMOJI_ENABLED` has never been on; in Production it is on since 2026-12-26 (Pacific Time). The tables are in `schema.prisma`; its triggers, checks and functions
are only in the migration.

- `image_ai_calls`: the lasting record, one row per paid picture call of any route. `callId`; `number`, 1, 2, 3 without a gap;
  `monthStart`, the UTC month in which the call was taken; `kind`, `personal` or `other`; `reservedMicroUsd`; `recordedMicroUsd`, null only
  while `open`; `state`, `open`, `settled`, `unknown` or `cancelled`; `ownerHash`, only for `personal`: the lowercase hexadecimal SHA-256
  of the id of the account; `accountDeleted`. It has no key to a user, so deleting an account never frees money that was spent
- `image_ai_call_place`: one row for the whole site. `callId` and `expiresAt`: the call that runs and its term; `acceptFrom`: from when
  picture calls are accepted, null is never; `fenced`: a writer must name itself; `openedFor`: the one database in which paid AI is allowed
- `personal_emoji_attempts`: one press of a person; `id` is the `callId`; `requestDigest` is a lowercase hexadecimal SHA-256 of
  everything that was sent, the id included; `outcome` is `running`, `stored`, `failed` or `not_billed`
- `personal_emoji_drafts`: at most one draft per person; `personal_emojis`: the saved picture, one per product. `bytes`: 1 to 307200 (300 KB)

What the database enforces for every writer:

- **A rise of `reservedMicroUsd` in `ai_monthly_budgets`**, which every paid AI call makes first, passes only when `openedFor` equals
  `ai_database_identity()`: the system identifier of the cluster, the OID of the database and `neon.timeline_id` (empty outside Neon),
  separated by `/`. **A restored copy is another database, so all paid AI, texts included, is refused in it from the first moment.** So is a
  database made with `CREATE DATABASE ... TEMPLATE`. Lowering a reservation always passes
- With `fenced` true a rise also needs the setting `clickmoji.ai_writer`, not empty, set with `set_config(..., true)` in the same transaction.
  It is not an authorization. The fence is never taken away
- A rise, and a check of a month against its calls, is refused above `READ COMMITTED`, because an older view could miss a closed place
- **The record never weakens.** A row begins as `open` with the next number and is never deleted. It becomes `settled` with any proven cost,
  `unknown` with the full reservation or `cancelled` with 0. From `settled` and `unknown` only a higher cost is possible, and the state is
  then `settled`; `cancelled` is final. What the call was taken with never changes
- At the end of a transaction a month has at least the recorded amounts of its picture calls as spent. Write the record first, then the month
- **A personal call and its attempt** are written in one transaction, in any order, and belong to one account; `other` calls have neither owner
  nor attempt. An attempt goes only with its account. Whatever deletes the user, `accountDeleted` of the call becomes true in the same
  transaction; it is never set while the account exists and never taken back
- The row of the place is never deleted. `TRUNCATE` is refused for the record and the place, and for the attempts and the months while a
  row of the record needs them

The database does not notice a new account with the id of a deleted one: that would need a trigger on `users`. The ids are random, and the
backup refuses such a copy. It checks all of these rules on every copy and against the copy before it
([ops.md](ops.md#the-check-of-the-picture-budget-in-the-backup-age-2098)). `stop` and `allow` of paid AI are in
[ops.md](ops.md#paid-ai-on-a-restored-database) too, and `open`, `close` and the query of the owner in
[Opening and closing of picture calls](ops.md#opening-and-closing-of-picture-calls-age-2098).

## Personal pictures

A picture that a person made with paid AI (AGE-2098). It is a draft of at most 24 hours in `personal_emoji_drafts`, or the saved picture of
one own private product in `personal_emojis`. The product has the address in `imageUrl`, exactly `/api/personal-emoji/<token>`; the token is
256 random bits (43 characters). Only the owner may read the picture or see the address, an administrator included.

- `imageUrl` has the token of the row of `personal_emojis`, or there is no row. Both change in one transaction that locks the `users` row
  of the owner first, `FOR KEY SHARE`: a deletion of the account waits, the creation of another product does not
- The picture is served only when the row, the owner and the present `imageUrl` of the product agree
- A draft becomes a picture in two ways: `POST /api/personal-emoji/save` makes a new product, and
  `PATCH /api/account/products/:productId` with `pictureToken` puts it on an own product (AGE-2090). The second one
  also locks the owner of a product that has no personal picture yet
- A replaced picture is gone from the working database and its former address answers `404`. Rows without the image
  stay: the address copied into the person's own history line (the screen shows the present picture of the product, the
  export gives nothing), the attempt with its token and the record of the cost. The picture cannot be rebuilt from them.
  Backups still have it until they are turned over, see [ops.md](ops.md#what-stays-of-a-replaced-or-removed-picture)
- `photo` as the `source` of a draft says only how it was made. The photo itself is nowhere
- An expired draft is not served or saved. There is no scheduled job: each request for the state, a press, an outcome
  or a save deletes at most 100 expired rows, whoever they belong to. The route of the picture deletes nothing

### Every reader and writer of `products.imageUrl`

Made from `master` 8459be10 before the first line of code. A new reader or writer gets a line here.

The text of an error of Prisma, its adapter or `pg` goes into no log, wherever it comes from: it can quote the row, and so the
address. `logFailure` (`src/lib/log-failure.ts`) writes the class and the code. An error that leaves our code, for Next or NextAuth to
print, goes through `hideFailure` first. A script opens and ends through `scripts/lib/database-script.ts`; only an `OperatorError`
(`src/lib/operator-error.ts`), or an error from before the database is opened, is printed in words. `src/test/raw-errors.test.ts`
holds the rule for the site and for every script that works with a database, with the reason of each place that prints a text.

Shows a personal address to its owner only, because it reads products in the scope of the person (`visibleProductsWhere`):

| Place                                                            | What it does                                                                                                            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `GET /api/products`, `/api/search`, `services/product-search.ts` | the cards of the person                                                                                                 |
| `/api/lists/:listId`, items of a list, `GET/POST /api/favorites` | the product of a line                                                                                                   |
| `GET /api/history`                                               | the current picture of a visible product; the address in the snapshot is only the fallback of a visible product         |
| `POST /api/history`                                              | copies the address into the person's own `list_history_items.productImageUrl` (`services/legacy-picture-transition.ts`) |
| history restore                                                  | copies ids, no address                                                                                                  |
| `smart-create`, import, own variants                             | the cards of the person; an own variant shows the picture of its product to its owner                                   |

Changed by AGE-2098, because the address or the file would otherwise get out, stay behind or break:

| Place                                                                                                                          | What it does                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/products`, `PUT /api/products/:id`                                                                                  | refuse a personal address in the body, also in `localizedImages`                                                                             |
| `PUT /api/users/:id`                                                                                                           | refuses a personal address in `image`: the family and administrators see it; no other writer of `User.image` takes an address from a request |
| `POST /api/categories`, `PUT /api/categories/:id`                                                                              | refuse a personal address in `imageUrl`: everybody gets the categories                                                                       |
| `PUT /api/products/:id`                                                                                                        | the catalogue editor cannot change a private product or its saved picture                                                                    |
| `DELETE /api/products/:id`                                                                                                     | a private product is not found; a saved picture also prevents deleting a shared product                                                      |
| `GET /api/account/export`                                                                                                      | null in products, favorites, lists and history                                                                                               |
| the four deletions of a user: `lib/account.ts`, `lib/family/membership.ts`, `lib/guest-cleanup.ts`, `lib/registration-undo.ts` | a private product that stays loses the address in the same transaction                                                                       |
| `components/ui/ProductImage.tsx`                                                                                               | not through the image optimizer; the placeholder when the picture does not load                                                              |
| `scripts/db-transfer.ts`                                                                                                       | such products are not exported, a file with such an address is refused, and in the target they are neither replaced nor removed              |
| `scripts/db-products.ts` `remove-duplicate-products`                                                                           | reports matching names of shared products only; never deletes                                                                                |

Never meet a personal address, or read it without giving it out:

| Place                                                                                                                                          | Why                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| bulk import, `services/import-plan-binding.ts`                                                                                                 | create shared products                                                                                                                     |
| catalog cleanup, repair, inventory and image audit, image locale and missing pictures reports, `emoji-batch-import`, the tools of own variants | read `isGlobal: true` only; a product with a personal picture is private                                                                   |
| pending emoji                                                                                                                                  | takes only products with `emojiPending: true` and `imageUrl: null`                                                                         |
| family lists and products                                                                                                                      | have the scope of the family, never private products of a person                                                                           |
| emoji library, upload and deletion of files                                                                                                    | work with addresses of UploadThing                                                                                                         |
| `PATCH /api/account/products/:productId` with `pictureToken` (AGE-2090)                                                                        | writes the address of the draft of the caller, deletes the former personal picture and clears the other picture columns in one transaction |
| `GET /api/categories`, `move-category`, `db-products` reassign, `db-lists`, `db-users`                                                         | neither read nor write the address                                                                                                         |
| `services/image-locale-membership.ts`, `image-locale-cells.ts`, `localized-pictures-backfill`                                                  | a personal address is in no group of the library, so nothing is changed                                                                    |
| `db-files`, `stored_image_opaque_references()`                                                                                                 | name the id of the row, not the address                                                                                                    |
| `services/catalog-export.ts`                                                                                                                   | reads files of `db-transfer`, which have no such address                                                                                   |
| offline copies                                                                                                                                 | the service worker keeps `/_next/static/` and the precached files only; lists live in the memory of the page                               |

## Indexes and constraints

- Indexed: `categoryId`, `name`, `listId`, `productId`, `userId`
- Unique: `email` on `User`, `userId + productId` on `Favorite`
- Partial unique index: `lists_one_active_per_user_idx` on `List.userId`
  where `isActive = true`

## Seed data

Seed lives in `prisma/seed.ts`. Current seed creates 17 categories and a large starter catalog.

## Migration checks

Before deploying `20260627000000_unique_active_list_per_user`, this query should
return no rows after the migration cleanup has run:

```sql
SELECT "userId", COUNT(*) AS active_count
FROM "lists"
WHERE "isActive" = true
GROUP BY "userId"
HAVING COUNT(*) > 1;
```

## Planned changes

- Optional: additional uniqueness for base items (when variants are absent)
