# API Overview

All endpoints are implemented as Next.js Route Handlers under `src/app/api`.

## Conventions

- Authentication uses NextAuth with JWT sessions.
- Admin-only endpoints validate `session.user.role === "ADMIN"` (not a guest) and that the account
  is the administration owner named by `ADMIN_OWNER_ID` ([admin-owner.md](admin-owner.md)).
  Non-administrators get `401`; an administrator who is not the owner gets `403` with `code`
  `ADMIN_OWNER_NOT_CONFIGURED` (variable missing or empty) or `ADMIN_OWNER_MISMATCH`.
- Errors are returned as `{ error: string }` with HTTP status codes.
- Public catalog browsing is allowed for anonymous users through `/categories` and
  `/categories/:categoryId/products`; user-specific actions such as lists, favorites, history,
  custom products, imports, and AI creation still require authentication.

## Auth

### `POST /api/auth/guest`

- Auth: public; starts a guest account/session with one list (`201`) or reuses an existing live
  session (`200`). What a guest may call is the table in [guest-shopping.md](guest-shopping.md)

### `POST /api/auth/guest-upgrade`

- Auth: live guest; sets a short-lived signed cookie to arm an explicit Google upgrade (`409` if expired)

### `POST /api/auth/register`

- Auth: public
- Body: `email`, `password`, `name?`, `callbackUrl?` (a path of this site of at most 512 characters for the
  link of the letter; any other value is ignored)
- Response: `{ message, emailSent, requiresEmailVerification, user }`
- Notes: validates password, applies rate limits, hashes password, creates default lists

### `GET|POST /api/auth/[...nextauth]`

- Auth: public
- Notes: NextAuth handlers

### `POST /api/auth/forgot-password`

- Auth: public
- Body: `email`
- Response: the same 200 and `{ message }` whether or not the account exists and the email went out; a failed send is only logged
- Notes: uses IP/email rate limits

### `POST /api/auth/reset-password`

- Auth: public
- Body: `email`, `token`, `password`
- Response: `{ message }`
- Notes: validates password and consumes one-time reset token

### `GET /api/auth/verify`

- Auth: public
- Query: `email`, `token`, `callbackUrl?`
- Notes: consumes email verification token and redirects to `/login?verified=...`, with the accepted `callbackUrl`

### `POST /api/auth/resend`

- Auth: public
- Body: `email`, `callbackUrl?` (as for `register`)
- Response: the same 200 and `{ message }` whether or not the account exists and the email went out; a failed send is only logged
- Notes: only active when email verification is required; uses IP/email rate limits

## Account

### `GET /api/account`

- Auth: signed in; returns the current account profile under `user`. `image` is the stored picture: the path of a
  character, the address of a Google picture, the path of the own photo, or `null`; for `null` the page derives a character from `id`

### `PATCH /api/account`

- Auth: signed in, not a guest (`403`, `GUEST_PROFILE`); changes the caller's own profile
- Body: `name?`, 1 to 80 characters (code points) after trimming, without control characters; `avatar?`, a key of
  `AVATAR_KEYS` in `src/lib/avatars.ts`, for example `egg`. At least one of them. An absent field stays as it is; both are
  written together or not at all. The server builds the path of the picture. The account comes from the session only;
  every other field, such as `id`, `email`, `role` or `image`, is ignored. The choice of a character also deletes the own
  photo, in the same transaction; there is no other call for that
- Response: `{ user: { name?, image? } }` with the stored values of the sent fields. The session has the new name after its next read, which takes it
  from the database; a name sent in a session update has no effect
- Errors: `400` with `NAME_INVALID` and `issue` (`required`, also for `null`; `tooLong`; `controlCharacter`), `400` with
  `AVATAR_INVALID` for `null`, an address or an unknown key, `400` with `INVALID_REQUEST` when both fields are absent or
  `name` is not a text, `401`, `429` (20 requests in 15 minutes for one account),
  `500` with `PROFILE_UPDATE_FAILED`

### `DELETE /api/account`

- Auth: signed in, not a guest; deletes the account after password or confirmation phrase check, with its photo
- Family: a member gets `409` with `CONSENT_REQUIRED` first and nothing is deleted; see [Family](#family). The same body with
  `familyConsent` deletes the account

### `PUT /api/account/photo`

- Auth: signed in, not a guest (`403`, `GUEST_PROFILE`); replaces the caller's own photo
- Body: the picture itself, JPEG, PNG or WebP, at most 1 MB (1048576 bytes, counted as they arrive). There is no field, so
  no request can name another account. The type is read from the content; the declared type and name are ignored
- The stored picture is made anew: orientation applied, centred square of at most 512 × 512, WebP of at most 150 KB,
  no metadata. A picture that does not fit gets a lower quality, then a smaller size
- Response: `{ user: { image } }`, the path of the photo with a new random token; the old path stops working
- Errors, each leaves the old picture as it was: `415` with `PHOTO_TYPE` (also SVG and GIF) or `PHOTO_ANIMATED` (WebP, APNG),
  `413` with `PHOTO_TOO_LARGE`, `422` with `PHOTO_DIMENSIONS` (more than 4096 × 4096 pixels) or `PHOTO_UNREADABLE` (damaged
  or cut off), `401`, `429` (20 requests in 15 minutes for one account), `500` with `PHOTO_SAVE_FAILED`

### `GET /api/account/photo/:token`

- Auth: the owner of the photo; with `FAMILY_LISTS_ENABLED` on also an account that is in the same family now. The token,
  the picture that is still in use, both memberships and the bytes are read in one statement
- Response: `image/webp`. Nobody signed in, a guest, a stranger, a former member, an administrator, a replaced and an
  unknown token, and a member while the switch is off all get the same empty `404`. Every answer is `private, no-store`
  with `nosniff`: at a shared browser the next person must not see the photo. The service worker does not keep it, and
  `images.localPatterns` closes it to the image optimizer
- The path is given to its owner, by `GET /api/account` and the upload, and to the family of the owner, by the
  [family answers](#family). The export, the session and the user lists of an administrator have `null` in `image` instead
- An administrator can replace or remove the picture of another user, and with it the photo (`PUT /api/users/:userId`)
- Failures are logged with the name and the code of the error only (`src/lib/log-failure.ts`), and Prisma does not print its
  own messages (`src/lib/prisma.ts`): the text of a database error can quote the token or the picture

### `GET /api/account/export`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`); downloads the caller's account data as a JSON attachment. The own photo is not in it: `image` is `null`. `createdVariants` lists the own variants; `product` is `null` for one whose product the caller cannot see any more
- Purchases follow the same [snapshot visibility rules](#get-apihistory) as `GET /api/history`.

### `GET /api/account/products`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`); the caller's own products: made by the caller, not in the
  shared catalogue, not of a family
- Response: `{ accountId, products }`, the newest first. A product is `id`, `name`, `nameEn`, `nameEs`, `categoryId`,
  `category` (`id` and the three names), `imageUrl`, `imageTextLocale`, `localizedImages`, `isCustom`, `updatedAt` and
  `hasPicture`, which is `false` only for a product whose picture is cleared completely. No owner, former English
  picture or emoji
- Every answer of this and of the two routes below is `private, no-store`. Errors: `401`, `403`, `500`

### `PATCH /api/account/products/:productId`

- Auth: as above. The order of the checks is sign-in, guest, body, owner
- Body: `updatedAt`, the version the person has seen, and at least one of `name` (at most 120 characters, stored
  normalized), `categoryId` and `removeImage: true`; or `updatedAt` and `pictureToken` alone. A new name can carry
  `confirmation`, as in smart-create
- `pictureToken` puts the caller's own picture draft in place of the picture of the product, or as its first one. In one
  transaction the former personal picture is deleted, the draft becomes the picture, every other picture column is
  cleared and the attempt is marked as saved. It takes no attempt and no money and works while
  `PERSONAL_EMOJI_ENABLED` is off. A product whose picture already is that of the token answers `200` without a write,
  so a repeated request is safe
- A new name is `name` and `nameEn`; `nameEs` is the name after a change in the Spanish interface and empty otherwise.
  Copies in the history keep the former name. `removeImage` clears every picture column and deletes the personal picture;
  files in the storage are not deleted
- Response: `{ accountId, product }`. When every sent field already has its value, this is the answer too, and nothing is
  written
- Errors: `400` (a body or a category that is not valid), `404` (not an own product of the caller: a product of somebody
  else, a shared one, one of a family and an unknown id answer the same), `409` with `PRODUCT_CHANGED`, `accountId` and the
  present `product`, `409` with `PRODUCT_CHOICE_REQUIRED`, `accountId`, `productId`, `cards` and `canReject`, `409` with
  `PICTURE_NOT_AVAILABLE` (only for `pictureToken`: the draft is expired, replaced by a newer one, already used or not
  the caller's; the text says which of the first two, otherwise that there is no such picture), `413`, `429` with `Retry-After` (60 writing
  changes an hour), `503` with `PRODUCT_BUSY` or `PRODUCT_SEARCH_FAILED`. These have written nothing. A `500` carries no
  code: whether something is written is not known
- The limit is counted in the database (`own_product_saves`) as the last step of the transaction of the write: a unit is
  spent exactly when the change is written. A transaction that certainly rolled back is run again; when the repeats are
  used up the answer is `503` with `PRODUCT_BUSY`
- The screen reads an answer of these three routes only through the schema in `src/lib/own-product-schema.ts`: a field
  that is missing or of another type, `categoryId` beside another `category.id`, or `hasPicture: false` beside a visible
  picture field makes the whole answer unreadable; fields it does not know are dropped. It believes a write only when the
  answer also names the account and the product that were sent and agrees with what was sent; otherwise it reads the list.
  Only a 200 is a success of a write or a full list. A version before the newest one the person has seen of the product
  (in the form or in the shown list, at the press) leaves the outcome unknown and replaces nothing. Of the cards of a
  `409 PRODUCT_CHOICE_REQUIRED` the screen offers to keep the name when no card has `match: exact`, and not when all do;
  both kinds together, or a `matchedVariant.id` that is not in `variants` of its card, are unreadable. It does not read
  `canReject` there

### `DELETE /api/account/products/:productId`

- Auth: as above. Deletes an own product with the caller's list rows, favourites and variants of it. The caller's history
  keeps the product name without its picture or link. A variant name stays visible if this deletion verified and
  detached the variant. This applies in both deletion outcomes.
- When rows of other people or of a family point at it, it stays for them without an owner, and a personal picture is
  cleared. No row of another person changes
- Response: `{ success: true, accountId, productId }`. Errors: `401`, `403`, `404`, `503` with `PRODUCT_BUSY`, `500`

### `POST /api/account/password`

- Auth: signed in; sets or updates the account password

## Users (admin)

### `GET /api/admin/funnel`

- Auth: admin; returns funnel conversion report metrics

### `GET /api/users`

- Auth: admin
- Response: list of users with counts and `completedSessions`

### `POST /api/users`

- Auth: admin
- Body: `email`, `password`, `name?`, `role?`
- Response: created user (no password)

### `PUT /api/users/:userId`

- Auth: admin
- Body: `email?`, `name?`, `password?`, `role?`, `image?`
- Notes: hashes password when provided. Without `image` the picture and the own photo of that user stay as they are
- The one exception to «only the owner changes the own photo»: an `image`, also `null`, replaces the picture of that user and
  deletes the own photo. The administrator does not see the token: in the answers a photo is `null`, the path of a photo and the
  address of a personal picture are refused with `400`, and being an administrator opens no photo of somebody else (`GET /api/account/photo/:token`)

### `DELETE /api/users/:userId`

- Auth: admin
- Notes: prevents deleting own account
- Family: for a member of a family the first answer is `409` with `CONSENT_REQUIRED` and nothing is deleted; the request is
  repeated with the body `{ familyConsent }`. The answer does not name the family or its lists
- Errors: `401` also when the caller stops being an administrator while the request waits; nothing is deleted

## Categories

### `GET /api/categories`

- Auth: public
- Response: categories with `_count.products`; the products of families are not counted

### `POST /api/categories`

- Auth: admin
- Body: `name`, `nameEn`, `emoji?`, `order`, `isCustom?`, `imageUrl?`
- Notes: requires either `emoji` or `imageUrl`; a taken `order` shifts that category and every later one up by one; an address of a personal picture is refused with `400`

### `PUT /api/categories/:categoryId`

- Auth: admin
- Body: `name?`, `nameEn?`, `emoji?`, `order?`, `isCustom?`, `imageUrl?`
- Notes: an address of a personal picture is refused with `400`, and the category keeps its picture; a taken `order` is swapped with its holder, in one transaction with the other fields: a failed save changes nothing; a replaced image stays in UploadThing; leftovers are removed by `npm run db:files`, which must run with the app stopped (with writers running it can delete a file attached during the run; a safe protocol is AGE-1472)

### `DELETE /api/categories/:categoryId`

- Auth: admin
- Notes: `409` with `CATEGORY_IN_USE`, and nothing is deleted, while a family has a product in it; cascades products; the image stays in UploadThing; leftovers are removed by `npm run db:files`, which must run with the app stopped (with writers running it can delete a file attached during the run; a safe protocol is AGE-1472)

## Family

For a signed-in account that is not a guest. The whole part is behind `FAMILY_LISTS_ENABLED`; while it is off every route
answers `503` with `FAMILY_OFF` before it reads the session. The person comes from the session only. The optional header
`x-family-membership` names the membership the page was opened with (`membership` in the answer of `GET /api/family`); a request of a
former one is refused as `FAMILY_NOT_FOUND`.

A refusal is `{ error, code }`: `GUEST_ACCOUNT` and `ORGANIZER_ONLY`, `LIST_DELETE_FORBIDDEN` (`403`); `FAMILY_NOT_FOUND` (`404`), the same for an
absent id, an id of another family and a draft of another member; `PRODUCT_NOT_FOUND` (`404`); `BUYER_NOT_FOUND` (`404`), the same for a person who left, one of another family
and one who never was; `ALREADY_MEMBER`,
`CONSENT_REQUIRED`, `LIST_EMPTY`, `LIST_DRAFT`, `LIST_COMPLETED`, `LIST_NOT_COMPLETED` (`409`); `INVITATION_INVALID` (`410`), the same for a used, revoked,
expired, replaced and unknown one; `VARIANT_MISMATCH`, `INVALID_REQUEST` (`400`); `FAMILY_FAILED` (`500`).

**Consent.** An action that may end the family is asked twice. The first request changes nothing and gets `409`
`{ code: "CONSENT_REQUIRED", consequences: { endsFamily }, consent }`. The second one sends `consent` back. When something
has changed in between, the answer is a new question.

**People.** The members, the persons of the lists, of the notifications and of the journal have `id`, `name` and `image`. `image` is
the stored picture, the path of an own photo included, while that person is in this family, and `null` for everybody else;
the page then shows the character that belongs to the `id`. A deleted account has no `id` and no name. No answer has an
email.

### `GET /api/family`

- Auth: signed-in, not a guest
- Response: `{ family }` with its members and `membership`, or `null`

### `POST /api/family`

- Auth: signed-in, not a guest
- Body: `name` (1 to 60 characters)
- Notes: creates a family; the caller is its organizer

### `POST /api/family/invitation`

- Auth: organizer
- Notes: a new invitation for 24 hours and one person; the previous one stops working

### `DELETE /api/family/invitation`

- Auth: organizer
- Notes: revokes the invitation

### `POST /api/family/join`

- Auth: signed-in, not a guest
- Body: `token`
- Notes: joins the family of the invitation; its term is judged again after the wait for the family

### `POST /api/family/leave`

- Auth: family member
- Body: `consent?`
- Notes: the own drafts are deleted; the last member takes the family along

### `DELETE /api/family/members/:userId`

- Auth: organizer
- Body: `consent?`
- Notes: removes a member

### `GET /api/family/journal`

- Auth: family member; the membership and the events are read in one statement
- Query: `before?`, the `older` of the previous page
- Response: `{ entries, older }`, the newest first, up to 30. An entry has `id`, `type`, `at` (milliseconds), `actor`,
  `subject`, `listName`, `product` and `bought` (`{ count, total }` of a completed list). `older` is `null` on the last page
- Notes: reads only. The place of a page is the time and the id of its last entry, so new events move nothing. A member
  who joined later sees the earlier entries too. `member_account_deleted` names nobody: the actor can be an administrator
  of the platform. A type that this version does not know, or an entry without what its text needs, is `unknown` with the
  time only. A `before` that is not a place is `INVALID_REQUEST`

### `GET /api/family/notifications`

- Auth: family member; the membership and the notifications are read in one statement
- Response: `{ notifications, unread }`. `unread` counts all unread ones of the caller. `notifications` has up to 20: the unread ones
  first, then those read within the last day, each part with the newest first. One has
  `id`, `event` (`list_published` or `list_completed`), `at` (milliseconds), `unread`, `list` (`id`, `name`), `actor`, `assignee`
  (of a published list), `bought` (`{ count, total }`) and `buyers` (of a completed list)
- Notes: reads only and marks nothing

### `POST /api/family/notifications/read`

- Auth: family member
- Body: `ids`, 1 to 20
- Notes: marks these as read. Only the own ones of this membership change; any other id is passed over in silence

### `GET /api/family/lists`

- Auth: family member
- Notes: published and completed lists and the own drafts. `assignee` is the buyer chosen when the list was published, with
  `me`; `null` is the whole family. A buyer who leaves while the list is open is no longer one

### `POST /api/family/lists`

- Auth: family member
- Body: `name`
- Notes: a new draft

### `GET /api/family/lists/:listId`

- Auth: family member
- Notes: the list with its items; a draft only for its author

### `DELETE /api/family/lists/:listId`

- Auth: family member
- Notes: deletes the list: a draft by its author, any other list by its author or the organizer

### `POST /api/family/lists/:listId/publish`

- Auth: family member
- Body: `assigneeId?`, the buyer, who is a member now; without a body, or with `null`, the list is for the whole family
- Notes: shows the draft to the family and notifies the buyer, or without one all other members; never the caller. An empty
  list and a buyer who is no member (`BUYER_NOT_FOUND`) are refused and nothing is written. A second press changes
  nothing: the first buyer stays, and nobody is notified again

### `POST /api/family/lists/:listId/complete`

- Auth: family member
- Notes: completes the list and notifies its author and its chosen buyer, once each and never the caller; a second press
  changes nothing

### `POST /api/family/lists/:listId/again`

- Auth: family member
- Notes: a new draft of the caller with the items of a completed list

### `POST /api/family/lists/:listId/items`

- Auth: family member
- Body: `items: { productId, variantId?, note? }[]`, up to 100
- Notes: adds products of the shared catalogue and of this family, all or none

### `PUT /api/family/lists/:listId/items/:itemId`

- Auth: family member
- Body: `isPurchased?`, `note?`
- Notes: marks an item or writes its note

### `DELETE /api/family/lists/:listId/items/:itemId`

- Auth: family member
- Notes: removes the item

### `POST /api/family/lists/:listId/products`

- Auth: family member
- Body and response: as [`POST /api/products/smart-create`](#post-apiproductssmart-create), with its limits, budget and `409` answers
- Notes: a new product of the family of the list; the request names no family. The name is compared with the shared catalogue
  and the products of the family. The membership and the list are checked before the AI is called and again under the lock when
  saving; a refusal (`FAMILY_NOT_FOUND`, `LIST_COMPLETED`) never makes a personal or a shared product, also for an administrator.
  The product is not on the list yet: adding it is the ordinary request

### `POST /api/family/lists/:listId/import`

- Auth: family member; a draft only its author
- Body and response: as [`POST /api/lists/import-text`](#post-apilistsimport-text) without `listId`, with its limits, budget and
  answers about a step
- Notes: the lines are compared with the shared catalogue and the products of the family; a card of anything else is not
  accepted. A new product is one of the family. `FAMILY_NOT_FOUND`, also for the id of a personal list, and `LIST_COMPLETED`
  are the whole answer and write nothing, also for an administrator; there is no fallback to a personal list. When the list is completed while
  the AI answers, rows that were added stay in the answer and the other lines are `unavailable`. `400` when a line with its
  note is longer than 1000 characters. Repeats and copies: "Repeating an import" in `docs/ai.md`

### `POST|PUT /api/family/products/picture`

- Auth: family member
- Body and response: as [`/api/admin/products/pending-emoji`](#getpostput-apiadminproductspending-emoji), with its limits
- Notes: the picture of a new family product, by its creator, with the `emojiOffer` of that creation and in the same membership.
  Neither the name nor the picture enters the shared picture library

### `DELETE /api/family/products/:productId`

- Auth: family member
- Notes: deletes a product of the family for everybody and writes one entry in the journal. The lists keep its name.
  `PRODUCT_NOT_FOUND` for anything else, also for one that is deleted already; then nothing is written

### `GET /api/family/search`

- Auth: family member
- Query: `q`, `locale?`
- Response: `{ products }`
- Notes: only products a family list accepts: the shared catalogue and the products of the family. The latter have
  `ofFamily: true`; no other answer has that field. The membership is checked before and after the products are read, so a
  person who left meanwhile gets `FAMILY_NOT_FOUND`

## Products

### `GET /api/products`

- Auth: public
- Query: `categoryId?`
- Response: products with `variants` and `category`. The variants are the shared ones and, after them, the own ones of the
  caller. **Every variant in every answer of the API has `isOwn`**, true for an own variant of the caller; an own variant of
  somebody else is in no answer, and its id is refused everywhere as an unknown one

### `POST /api/products`

- Auth: admin
- Body: `name`, `nameEn`, `categoryId`, `isCustom?`, `imageUrl?`, `imageTextLocale?`, `localizedImages?` (only the languages listed in `src/lib/image-languages.ts` are stored), `variants?`
- Notes: a product without a picture is allowed and shows the placeholder; can create variants in same request

### `PUT /api/products/:productId`

- Auth: admin
- Body: `name?`, `nameEn?`, `categoryId?`, `isCustom?`, `imageUrl?`, `imageTextLocale?`, `localizedImages?`, `variants?`
- Notes: never changes the stored `emoji` values; upserts/deletes shared variants (an own variant of a person is not read, changed, deleted or returned, and its id is unknown here); a variant without an `id` reuses a stored one of this product with the same `name` and `nameEn`, so a repeated save keeps the rows and their favorites; for the same reason, removing a variant and adding one with the same names in one save keeps the stored variant (id, picture, favorites, list items), and to replace it the removal is saved first; a removed variant that a shopping list item uses is kept, so it is not replaced even then; `localizedImages` (`{"<language>": "<url>"}`) replaces the entries of the languages listed in `src/lib/image-languages.ts` (an absent one is removed) and keeps the entries of any other language; leaving it out keeps the dictionary; a replaced image stays in UploadThing; leftovers are removed by `npm run db:files`, which must run with the app stopped (with writers running it can delete a file attached during the run; a safe protocol is AGE-1472)

### `DELETE /api/products/:productId`

- Auth: admin
- Notes: the product's images stay in UploadThing; leftovers are removed by `npm run db:files`, which must run with the app stopped (with writers running it can delete a file attached during the run; a safe protocol is AGE-1472)

### `POST /api/products/:productId/variants`

- Auth: signed in, not a guest (`403`). Behind `OWN_VARIANTS_ENABLED`: while it is off the answer is the `404` of an unknown
  product, before anything is read ([ops.md](ops.md#own-variants-the-switch-and-the-rollback-age-1980))
- Body: `name` (<= 120 chars), `confirmation?: { name, rejected: string[] }`; payload <= 8 KiB (`400`/`413`)
- Response: `{ variant }`, an own variant of the caller. For an administrator and a shared product it is a shared variant
- `409` `PRODUCT_CHOICE_REQUIRED` with `cards` and `canReject`; nothing is written. `canReject: false`: the name is taken in this
  product by one of `cards`. `canReject: true`: similar cards, and the same request with all of them in `confirmation.rejected`
  saves the variant
- `404` for a product the caller cannot see. `503` `PRODUCT_SEARCH_FAILED` when the search failed. `503` `variant_busy` when a tool
  or another request holds the rows; nothing is written, and the same request may be sent again
- Limited to 20 attempts to save an hour per user (`429`), counted with the renames; a refusal by the search is not an attempt.
  No AI is called
- On the screen: the page of a category, from the form of an own product, a long press on a card or its button "⋯"

### `PATCH /api/products/:productId/variants/:variantId`

- Auth: signed in; the owner of the variant. Behind the same switch
- Renames an own variant. Body, limit and answers as above; the variant itself is not among the names that are taken
- Any other id, a shared variant for an administrator included, gets the `404` of an unknown one

### `DELETE /api/products/:productId/variants/:variantId`

- Auth: signed in; the owner of the variant. Works with the switch off too
- Response: `{ success: true }`. Items of the own lists stay as the plain product, the star is removed. The stored
  variant name remains in the snapshot but is hidden: deleting just a variant does not verify it for history.
  `404` and `503` `variant_busy` as above

### `POST /api/products/bulk-import`

- Auth: admin
- Body: `productNames: string[]` (1..50 items, <= 120 chars each, <= 2000 chars total; payload <= 32 KiB, `400`/`413`)
- Notes: Gemini categorization + translation; skips names that the shared catalogue already has (private products do not count); rate limited to 10 requests/hour per admin user and takes one unit of the admin daily AI budget plus a monthly monetary reservation before the analysis (`403` off, `429` daily used up, `503` with `ai_month_used_up` when the month is used up, with `ai_busy` when only open calls hold its money, without a code when the budget cannot be read; no provider call then); response includes `promptVersion` and `model`

### `POST /api/products/smart-create`

- Auth: signed in
- Body: `productName` (<= 120 chars), `categoryId?` (`^[a-zA-Z0-9_-]{1,64}$`),
  `draft?: { nameRu, nameEn, categoryId }`, `confirmation?: { name, rejected: string[], draft? }`;
  payload <= 8 KiB (`400`/`413`)
- Response: `{ exists: true, product }` for the single `exact` card (`product.matchedVariant` names
  the variant, if any), or `{ product, emojiOffer, promptVersion?, model? }` for a created product
- `409` when a person has to decide; nothing is created. `code` is `PRODUCT_CHOICE_REQUIRED` (with
  `cards` and `canReject`) or `PRODUCT_CONFIRMATION_REQUIRED`; `draft` is returned when the AI has
  already been paid for, and sending it back with a confirmation costs nothing more. `503`
  `PRODUCT_SEARCH_FAILED` when the search failed
- Notes: the existing cards are searched before any limit, budget or AI call; the AI is called only
  for a confirmed name without a draft (see "Existing cards before paid AI" in `docs/ai.md`). Then
  it is limited to 20 requests/hour per user and takes a unit of the daily AI budget and a monthly
  monetary reservation (`403` off, `429` daily used up, `503` with `ai_month_used_up` when the month is used up, with `ai_busy` when only open calls hold its money, without a code when the budget cannot be read;
  no provider call then). Non-admin users have no lifetime creation cap and
  create user-scoped products, while admins create global products. The route makes no picture and
  does not self-call `/api/emoji/generate` or `/api/emoji/upload`: `emojiOffer` lets the creator
  ask for one through `POST /api/admin/products/pending-emoji`

### `POST /api/products/move-category`

- Auth: admin
- Body: `productIds: string[]`, `newCategoryId`

## Lists

### `GET /api/lists`

- Auth: signed in
- Response: lists with `_count.items`

### `POST /api/lists`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Body: `name` (a string of 1 to 100 characters after trimming, otherwise `400` before any write),
  `isActive?`
- Notes: deactivates existing active list when `isActive` is true

### `POST /api/lists/init`

- Auth: signed in
- Notes: creates default lists if none exist: five for an account, one for a guest. The session is checked again
  under the lock of the user row; one that became stale meanwhile gets `401` and creates nothing

### `GET /api/lists/:listId`

- Auth: signed in
- Response: list with `items` and `product.category`

### `PUT /api/lists/:listId`

- Auth: signed in
- Body: `name?` (when sent, the same check as for `POST /api/lists`), `isActive?`
- Notes: deactivates other lists when activating

### `DELETE /api/lists/:listId`

- Auth: signed in
- Notes: activates oldest remaining list when active list is deleted

### `POST /api/lists/:listId/items`

- Auth: signed in
- Body: `items: Array<{ productId, variantId?, note? }>`, at most 100 items
- Notes: allows duplicates (different notes); all-or-nothing: the whole batch is validated (`400` for
  more than 100 items, a missing `productId` or a variant of another product, `404` for a product the
  user cannot see) before one transactional insert, so an error never leaves part of the batch

### `PUT /api/lists/:listId/items/:itemId`

- Auth: signed in
- Body: `isPurchased?`, `note?`
- Notes: sets or clears `purchasedAt`

### `DELETE /api/lists/:listId/items/:itemId`

- Auth: signed in

### `POST /api/lists/import-text`

- Auth: signed in
- Body: `text` (<= 2000 chars), `listId` (`^[a-zA-Z0-9_-]{1,64}$`); payload <= 16 KiB (`400`/`413`),
  plus `requestId` (made by `newImportRequestId()`) and optional `choices`
- Notes: one line of the text is one product. Every line is searched first (see "Existing cards
  before paid AI" in `docs/ai.md`). A line with one `exact` card is added without AI; quantities
  such as `20%`, `1,5 л`, `½ cup`, `2–3 шт` go to `note` as written, unless a card is named with the
  number ("7 Up"). A cut of meat without a card of
  its own is added as the animal with the cut in `note`. A line with a comma that is not between digits, or
  with a semicolon, is also searched by parts and may come back as a question: one product or
  several. All lines without a card go to the AI in one call, and its answer comes back as drafts.
  Nothing is created, and no AI proposal is added, without a choice of the person
- `choices`: at most one entry per line: `{ line, pick?, single?, draft?, confirmation?, note? }`.
  `pick` is `{ productId, variantId }` of a visible card; `confirmation` is
  `{ name, rejected, draft? }` as in `smart-create`. `note` is only what the AI added (`addition` of the
  answer): the note of the line itself is always made from `text`. A malformed or repeated entry, or an
  addition above 500 characters, gets `400` and nothing is written
- Response: `{ message, results: { added, created, unresolved, emojiOffer? } }`. Each entry of
  `unresolved` has the line, its `note` (with a draft: the one the new product gets), the `addition` of
  the AI, also a part of `note` and empty when there is none, its cards or draft, and a `kind`: `exact`,
  `similar`, `split`, `new`,
  `unavailable` (not parsed yet: limit, budget, not configured, a failure before the call), `unknown`
  (a call was started and its result is not there, for example after a `503` or a timeout of the
  provider; the answer is `200` even when no line was added), `unrecognized`.
- Errors: `503` `IMPORT_SEARCH_FAILED` when a search failed (nothing is written); `409`
  `IMPORT_EXPIRED` for a request older than 24 hours and `IMPORT_REUSED` for the same `requestId`
  with another list, text or choices; `429` with `Retry-After` for a new request of a user with too
  many stored ones (1000, or 16 MB as a soft threshold, within 48 hours), before anything is
  searched or written; a refusal before the AI call (`403`, `429`, `503`) only when no line has anything
  else to report, otherwise it is the `unavailable` kind of the lines. Once something is written, the
  answer always names it
- Repeats: the same request never writes or pays twice, on any server instance, and does not bring
  back a row removed from the list. See "Repeating an import" in `docs/ai.md`
- Limits: 10 AI calls/hour per user and one unit of the daily AI budget, only when the AI is called;
  repeats and concurrent copies of a request take no further hourly unit

## History

### `GET /api/history`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Response: recent list completion snapshots with items; the mark `isOwn` of the variant stands on the item itself
- A missing product link leaves the purchase in history. Only `productWasOwn` preserves its product name; otherwise
  the name is `—`. This says nothing about the variant. A linked variant must be visible and match the product if
  present. A missing, foreign or mismatched target hides the variant even if `variantWasVisible` is true. Only with
  `variantId: null` does that mark preserve the variant name, without a live picture or link. Neither internal mark
  is returned here, at completion or in the account export.

### `POST /api/history`

- Auth: signed in
- Body: `listId`
- Notes: snapshots list items into history and clears items from the source list in one
  transaction under a row lock on the list; only the items that were snapshotted are removed, so an
  item added concurrently stays in the list. A second complete of the same list gets `400`
  (`List is empty`)

### `DELETE /api/history/:historyId`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Notes: deletes a history entry owned by current user

### `POST /api/history/:historyId/restore`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Body: `name?` (when sent, the same check as for `POST /api/lists`; without it the name of the
  snapshot, shortened to 100 characters)
- Response: `{ listId, createdCount, skippedCount }`
- Notes: restores history snapshot into a new list and skips missing/invalid product references;
  the list and its items are created in one transaction, so a failure leaves no list behind

## Favorites

### `GET /api/favorites`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Response: favorites ordered by `usageCount`

### `POST /api/favorites`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Body: `productId`
- Notes: upsert with `usageCount` increment

### `DELETE /api/favorites`

- Auth: signed in, not a guest (`403`, `GUEST_ACCOUNT`)
- Query: `productId`

## Search

### `GET /api/search`

- Auth: public
- Query: `q`, `locale?`
- Notes: returns the top 10 cards, best class first (`match`: `exact`, `words`, `fuzzy`). Searches
  products and variants by `name` and `nameEn` in any word order, with the RU/EN/ES word groups and
  `pg_trgm` similarity; `matchedVariant` is the variant that matched, or `null`. A signed-in user also
  finds their own private products, an anonymous one only shared products

## Emoji

### `GET /api/emoji/library`

- Auth: admin; searches saved images in the emoji library

### `GET /api/emoji/search`

- Auth: public
- Query: `q`, matched against the Russian and English labels, tags and shortcodes
- Response: `{ query, results, count }`; `label` is in the request language

### `POST /api/emoji/generate`

- Auth: admin
- Body: `productName` (<= 120 chars), `description?` (<= 500 chars); payload <= 16 KiB (`400`/`413`)
- Response: `{ base64, message, provider, model, promptVersion, cacheKey }`
- Notes: provider selected by `AI_PROVIDER`; rate limited to 20 requests/hour per admin user and goes through [the one door of picture calls](ai.md#the-one-door-of-picture-calls): one unit of the admin daily AI budget and a monthly reservation (`403` off, `429` daily used up, `503` `ai_busy` with `Retry-After: 30` while another picture call runs, `503` `ai_month_used_up`, `503` without a code when the budget cannot be read; no provider call then)

### `GET /api/personal-emoji`

The personal pictures (AGE-2098) are for signed-in people, not for guests (`403`, `GUEST_ACCOUNT`). The window of a new item in a category calls them: its first request is `GET`, when a signed-in person opens it,
and it shows nothing of the pictures while `enabled` is `false` and there is no draft.
Every answer of theirs is `Cache-Control: private, no-store`, and a refusal
has `code` and `error` in the language of the request; `401`, the hourly `429` and a malformed JSON body have `error` only.

- Response: `{ enabled, draft, attempts, usedUp }`. `enabled`: a new picture may be made, by the switch
  ([ops.md](ops.md#personal-pictures-the-switch-and-the-rollback-age-2098)) and the settings; `draft`: `null` or
  `{ token, imageUrl, name, source, expiresAt }`, also while it is off (`name` is empty after a photo); `attempts`: `null` or `{ limit, left }` of the UTC month;
  `usedUp`: `null` or `{ code, message, until }` with the reason of [Busy and used up](ai.md#busy-and-used-up)

### `POST /api/personal-emoji`

- One press of «Create». `multipart/form-data`, at most 1 MB in all, each field once and no other field: `id` (a new lowercase UUID for each
  press), `form`, `categoryId`, optionally `productId` and
  - `form=text`: `name` (<= 120 chars);
  - `form=photo`: `photo` (JPEG, PNG or WebP), `hint?` (<= 120 chars)
  - `productId`: the press draws a new picture for this own product of the caller. No equal card is looked for, because
    the product exists. It is part of the digest of the press; a press without it has the digest it had before. A product
    that is not an own one of the caller answers `404` `personal_product_gone` before any payment
- `401` without a session, then `404` `personal_pictures_off` for everybody whom the switch does not let in; both before the body is read
- Response: an outcome. `200` `{ outcome: 'stored', picture }`, where `picture.state` is `draft` (with `draft`), `saved` (with `token`,
  `productId`, `imageUrl`), `replaced`, `expired` or `gone` (it was saved, and the product or its picture is not there any more);
  `202` `{ outcome: 'running' }`; `200` `{ outcome: 'failed', counted }` for a repeated press of a failed call. All but a draft have `message`
- **The same `id` with the same request never pays twice**: it gets the outcome of the first press. The same `id` of another account or
  with any other field gets `409` `personal_press_invalid`, which tells nothing else
- Before any payment, in this order: the fields (`400` `personal_request_invalid`, `personal_name_invalid`; `413` `PHOTO_TOO_LARGE`), a known
  `id`, the photo (`415` `PHOTO_TYPE`, `PHOTO_ANIMATED`; `422` `PHOTO_DIMENSIONS`, `PHOTO_UNREADABLE`), the category (`400`
  `personal_category_invalid`), 20 presses an hour (`429`), the key of Google (`503` `personal_google_unavailable`), an equal card by name (`409`
  `personal_exact_card` with `cards` and `canReject: false`; `503` `PRODUCT_SEARCH_FAILED`), then [the one door](ai.md#the-one-door-of-picture-calls):
  `ai_off` (`403`), `ai_day_used_up` (`429`), `ai_busy`, `ai_month_used_up`, `personal_share_used_up`, `personal_attempts_used_up`,
  `ai_unavailable` (`503`)
- **A known outcome comes before every refusal of that list after the `id`.** The first press may be accepted while the second one is being
  checked. So before any of these refusals, or a `500` of these checks, the `id` is asked for again: an accepted press gives its outcome (or `409`
  `personal_press_invalid` to another account or request), and the refusal stands only for an `id` that no call has.
  When this question fails too, the answer is `500` `personal_request_failed`: it is not known whether the `id` was accepted, so press again with the same one
- After a call: `422` `personal_refused_by_rules`, `502` `personal_no_picture`, `503` `personal_google_unavailable`, each with `counted` when it
  is known. The text says that the attempt was counted only when it was

### `POST /api/personal-emoji/outcome`

- The same body as the press whose answer was lost; works while the switch is off. **It never starts a call**
- Response: as above. An `id` that no call has is refused exactly like a foreign one, `409` `personal_press_invalid`
- That `409` proves nothing about the first request at any time: it may still reserve and be paid. A client must not take
  it as «not received» and must not make a new `id` without an explicit action of the person; the same `id` with the same
  request can always be sent again. A `running` once heard is not undone by a later `409`.

### `POST /api/personal-emoji/save`

- Body: `{ token, name, categoryId, confirmation?: { name, rejected: string[] } }`; payload <= 8 KiB; works while the switch is off
- Response: `{ product, alreadySaved, message }`: the private product of the caller, also for an administrator. A repeated save gives the
  product that the first one made. It takes no attempt and no money
- `409`: `personal_draft_expired`, `personal_draft_replaced`, `personal_saved_gone`, `personal_press_invalid` (no draft of the caller),
  `personal_exact_card`, and `PRODUCT_CHOICE_REQUIRED` with `canReject: true`: the same request with all `cards` in
  `confirmation.rejected` saves it

### `GET /api/personal-emoji/:token`

- The WebP for its owner: an unexpired draft, or the picture that a product of theirs shows now. `private, no-store` and `nosniff`
- Everybody else, an administrator included, and every unknown, replaced or expired token get the same empty `404`

### `GET|POST|PUT /api/admin/products/pending-emoji`

- Auth: signed in, not a guest; the `GET` queue of the same path is for administrators only
- Body: `scope` (from `emojiOffer` of the request that created the product), `productId`
- Response: `{ imageUrl }`
- Notes: `POST` makes one picture, `PUT` saves it to the product. A scope belongs to one user and
  names only the products that user has just created; anything else gets `404`. One attempt per
  product, 20 requests/hour per user, one unit of the daily AI budget and a monthly reservation,
  with the answers of [`POST /api/emoji/generate`](#post-apiemojigenerate). A busy or used up answer does not use the one attempt.
  Needs the shared Redis: without it there is no working offer, and products are created as usual

### `POST /api/emoji/upload`

- Auth: admin
- Body: `base64`, `productName?`
- Response: `{ imageUrl, fileName }`
- Notes: rate limited to 40 requests/hour per admin user

### `DELETE /api/emoji/delete`

- Auth: admin
- Body: `imageUrl`
- Notes: refuses with 409 while the library, a product (either picture) or a category shows the
  file. The check and the delete are not atomic: a concurrent request attaching the same URL can
  still race it (AGE-1472).

## UploadThing

### `GET|POST /api/uploadthing`

- Auth: admin for the `productImage` uploader
- Limits: one image per request, maximum 2 MB
- Notes: the unused avatar uploader was removed; product and category images share the
  administrator-only uploader

### Image optimizer allow-list

- `images.remotePatterns` in `next.config.ts` has one entry, for our UploadThing app:
  `{ protocol: 'https', hostname: '3kv5vvupx6.ufs.sh', port: '', pathname: '/f/*', search: '' }`.
- Guarantee (semantics of the installed Next: `matchRemotePattern` over WHATWG `URL`): the
  optimizer accepts an initial external URL only with protocol `https:`, hostname exactly
  `3kv5vvupx6.ufs.sh` (`utfs.io`, other `ufs.sh` subdomains and
  `x.3kv5vvupx6.ufs.sh` do not pass), empty `port` (an explicit `:443` normalizes to empty
  and passes), empty `search` (a trailing `?` passes), and a pathname matching picomatch
  `/f/*` with `{ dot: true }` — one non-empty segment after `/f/` with an optional trailing
  slash. The fragment is not checked; percent-encoding (`%2F`) stays inside one encoded segment.
- This allow-list is not API validation and does not cover every `<img>`: `products.imageUrl`,
  `categories.imageUrl`, and `list_history_items.productImageUrl` accept values without this
  check, and admin renders marked `unoptimized` fetch their source directly.
- Plain legacy `https://utfs.io/f/<key>` references are converted to the app host before
  optimization. Both hosts still identify the same file for deletion protection (AGE-997).
  The allow-list applies to the initial URL; it does not guarantee per-hop redirect checks.
