# Data Model

Source of truth: `prisma/schema.prisma`.

## Models (summary)

### User

- `id`, `email`, `name`, `image`, `role`
- `image` is the path of a character (`/avatars/<key>.webp`) or the address of a Google picture. A new row gets a random
  character when no picture is supplied; an older row may be `null` and is not filled (`src/lib/avatars.ts`)
- `password` is stored as a bcrypt hash (created in registration handler)
- `emailVerified` is nullable and used by verification-gated sign-in
- `createdProductsCount` counts private products created by smart-create and confirmed imports, without a lifetime cap
- Relations: `lists`, `favorites`, `histories`, `aiUsage`, `importRequests`

### EmailVerificationToken

- `email`, `token`, `expiresAt`
- Used by `/api/auth/register`, `/api/auth/verify`, `/api/auth/resend`

### PasswordResetToken

- `email`, `token`, `expiresAt`
- Used by `/api/auth/forgot-password` and `/api/auth/reset-password`

### Category

- `name`, `nameEn`, `emoji`, `isCustom`, `imageUrl`, `order`
- Relations: `products`

### Product

- `name`, `nameEn`, `emoji`, `isCustom`, `imageUrl`, `isGlobal`, `createdById`
- Relations: `category`, `variants`, `items`, `favorites`
- Admin-created products are global; signed-in user smart-created products are scoped through
  `createdById`

### ProductVariant

- `name`, `nameEn`, `emoji`
- Relation: `product`
- Used in admin product forms and product selection flows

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

### ImportRequest

- Table `import_requests`, primary key (`userId`, `requestId`): one row per step of "Import list from
  text", deleted with the user (cascade)
- `fingerprint`: hash of the whole content of the step; `written`: what it added and which lines are
  left, committed together with the items and products; `parseStartedAt` and `parse`: the one paid AI
  call and its result; `response`: the final answer; `expiresAt`: 48 hours after creation
- Read and written only by `src/lib/services/import-request-store.ts`; the rules are in
  `docs/ai.md`, "Repeating an import"
- A temporary service copy of what is in the lists: expired rows are deleted by later imports, and
  the table is not part of the account export

### Personal photo (table only, not used yet)

- Table `user_avatar_photos`, added by the migration `20261224060000_add_user_avatar_photos`. It is not in
  `prisma/schema.prisma`, and no code reads or writes it
- `userId`: primary key, so one row per user; deleted with the user (cascade)
- `token`: unique text; `bytes`: the picture, 1 to 153600 bytes (150 KB), enforced by the database constraint
  `user_avatar_photos_bytes_check`; `updatedAt`. All columns are required

### ListHistoryItem

- Snapshot fields for product/category/variant/name/emoji/image
- Keeps historical data even when source products change later
- Relation: `history`

### Item

- `isPurchased`, `note`, `purchasedAt`
- Relation: `list`, `product`, optional `variant`
- Duplicates are allowed to support different notes per item

### Favorite

- `usageCount`
- Unique per `userId + productId`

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
