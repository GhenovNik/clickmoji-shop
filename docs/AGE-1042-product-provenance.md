# AGE-1042: Product provenance in tracked fixtures

This is a source-only examination of the tracked seed and synthetic product fixtures, the schema, migration and creation paths. It does not describe the contents or distribution of any deployed database. The examples below are fixture definitions, not observed production rows.

## Evidence and counts

`prisma/seed.ts` defines 166 product entries across 18 categories, counted as literal product objects, including repeated names in different categories (for example Waffles). It skips the entire seed if any category exists, so these are input counts, not a guarantee of inserted rows. For example Tomato in Vegetables and Milk in Dairy are created with `isCustom: false`; the seed does not specify ownership or global scope. Under the current schema defaults they have `isGlobal: true` and `createdById: null`. This supports a seed origin for those fixture definitions, but a matching name or flags on another row cannot establish that origin.

`src/app/api/private-product-access.test.ts` defines three synthetic rows: global Milk (`isGlobal: true`, `createdById: null`), Grandma Anya cheese (`false`, `user-a`), and My bread (`false`, `user-b`). These demonstrate visibility cases, not the historical creation events of real products. The ten strings in `scripts/products-input.json` are import input names, not ten persisted product rows; their presence alone does not prove creation.

## What the fields can and cannot establish

The initial schema predates the ownership fields. Migration `prisma/migrations/20260223062000_add_user_product_scope_fields/migration.sql` adds `isGlobal` with default true and nullable `createdById`, with a foreign key that sets the creator to null on deletion. Thus legacy rows receiving defaults can look like seeded rows. The current `prisma/schema.prisma` retains these defaults. Neither field records a source or migration timestamp; a null creator is not proof of a seed, administrator, or absent historical creator. `isCustom` describes a product attribute, not a reliable provenance marker: seed and bulk import explicitly use false, while other paths can also create products.

`src/app/api/products/smart-create/route.ts` creates products with the current user as creator and sets `isGlobal` according to whether that user is an administrator. `src/app/api/lists/import-text/route.ts` similarly assigns the session user and role-based scope. These paths support user-created private and administrator-created global origins, but the same flag combinations alone do not identify which path made a row. `src/app/api/products/bulk-import/route.ts` and `scripts/db-products.ts` create non-custom products without specifying ownership or scope, so current defaults produce global, creator-null rows, as does the seed. The general product creation route likewise omits those scope fields. No fixture establishes the original source of an arbitrary row with matching values.

## Visibility consequences

`src/lib/product-visibility.ts` selects every global product and, for an authenticated user, products whose `createdById` matches that user. Anonymous users see only global products. Consequently the synthetic global Milk is visible to everyone; Grandma Anya cheese is visible to user-a, not user-b or an anonymous caller; My bread is visible to user-b. A private row with a null creator matches no user and is not selected by this predicate. A global row remains visible even when its creator is null. These conclusions describe the predicate, not proof that every historical or future endpoint applies it.

The examined fixture set supports examples of seeded catalog entries and synthetic global and owner-private access cases. It does not establish actual row counts, real-world source proportions, or a unique origin for legacy/defaulted rows. Recovering an individual row's origin requires independent evidence beyond these flags.
