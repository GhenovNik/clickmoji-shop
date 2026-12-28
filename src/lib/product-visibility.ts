import { Prisma, type PrismaClient } from '@prisma/client';

/**
 * Whose products a query is about. Every caller names it.
 *
 * `userId`: outside a family list. The shared catalogue and the private products of this person; a
 * null is an anonymous caller. A family product is never among them.
 * `familyId`: in a list of this family. The shared catalogue and the products of the family; a
 * private product of nobody, the caller included. The id comes from a checked membership.
 */
export type ProductScope =
  { userId: string | null | undefined; familyId?: never } | { familyId: string; userId?: never };

// Prisma reads an undefined condition as no condition, so a missing family must not become one.
function familyOf(scope: ProductScope): string | null {
  if (!('familyId' in scope)) return null;
  if ('userId' in scope || typeof scope.familyId !== 'string' || !scope.familyId) {
    throw new Error('A family scope needs the id of the family');
  }
  return scope.familyId;
}

/** Products the scope shows, as a Prisma condition. */
export function visibleProductsWhere(scope: ProductScope): Prisma.ProductWhereInput {
  const familyId = familyOf(scope);
  if (familyId !== null) return { OR: [{ isGlobal: true }, { familyId }] };
  const { userId } = scope;
  return { OR: [{ isGlobal: true }, ...(userId ? [{ createdById: userId }] : [])] };
}

/**
 * The same rule for a product that was read by its id, outside a family list: a relation that a query
 * loads is a read of its own, and the product may have changed since the condition was asked.
 */
export const isVisibleProduct = (
  product: { isGlobal: boolean; createdById: string | null },
  userId: string
) => product.isGlobal || product.createdById === userId;

/**
 * The same rule for raw SQL: a condition on a `products` row with the alias `p`. Change it together
 * with `visibleProductsWhere`; no other raw query writes this condition by hand.
 */
export function visibleProductsSql(scope: ProductScope): Prisma.Sql {
  const familyId = familyOf(scope);
  if (familyId !== null) return familyProductsSql(Prisma.sql`${familyId}`);
  const { userId } = scope;
  return userId
    ? Prisma.sql`(p."isGlobal" = true OR p."createdById" = ${userId})`
    : Prisma.sql`p."isGlobal" = true`;
}

/** The rule of a family for a statement that reads the membership itself: its id is a column. */
export function familyProductsSql(familyId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(p."isGlobal" = true OR p."familyId" = ${familyId})`;
}

/**
 * A variant of the shared catalogue: one without an owner. This is what a tool of the catalogue and
 * a family list see; an own variant of a person is for them an id that does not exist.
 */
export const SHARED_VARIANTS = {
  createdById: null,
} as const satisfies Prisma.ProductVariantWhereInput;

/** The same for raw SQL: a condition on a `product_variants` row with the alias `v`. */
export const SHARED_VARIANTS_SQL = Prisma.sql`v."createdById" IS NULL`;

/**
 * Whose variants the scope shows, as a Prisma condition: the shared ones, and for a person also the
 * own ones. It is only half of the rule. The product must be visible to the scope too, so a query
 * that does not come from a visible product takes `variantsOfVisibleProductsWhere`.
 */
export function visibleVariantsWhere(scope: ProductScope): Prisma.ProductVariantWhereInput {
  if (familyOf(scope) !== null || !scope.userId) return SHARED_VARIANTS;
  return { OR: [SHARED_VARIANTS, { createdById: scope.userId }] };
}

/** The same half of the rule for raw SQL. */
export function visibleVariantsSql(scope: ProductScope): Prisma.Sql {
  if (familyOf(scope) !== null || !scope.userId) return SHARED_VARIANTS_SQL;
  return Prisma.sql`(v."createdById" IS NULL OR v."createdById" = ${scope.userId})`;
}

/** The whole rule for a query that starts from variants: both the variant and its product are visible. */
export const variantsOfVisibleProductsWhere = (scope: ProductScope) =>
  ({
    product: visibleProductsWhere(scope),
    ...visibleVariantsWhere(scope),
  }) satisfies Prisma.ProductVariantWhereInput;

type Owned = { createdById: string | null };

/**
 * The only way a variant enters an answer: the id of its owner becomes the mark `isOwn`. Read the
 * column with `OWNED_VARIANT_OMIT` or an explicit select.
 */
export function markVariant<T extends Owned>(
  { createdById, ...variant }: T,
  userId: string | null | undefined
): Omit<T, 'createdById'> & { isOwn: boolean } {
  return { ...variant, isOwn: !!createdById && createdById === userId };
}

/**
 * The variants of one product as an answer lists them: the shared ones first, in the order of the
 * query, then the own ones by the time of their creation.
 */
export function markVariants<T extends Owned & { createdAt: Date }>(
  variants: T[],
  userId: string | null | undefined
) {
  const own = variants
    .filter((variant) => variant.createdById)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return [...variants.filter((variant) => !variant.createdById), ...own].map((variant) =>
    markVariant(variant, userId)
  );
}

/**
 * List items whose product the user may see. Items created before the write paths enforced
 * visibility can reference another user's private product; reads must not return them.
 */
export function visibleItemsWhere(userId: string | null | undefined): Prisma.ItemWhereInput {
  return { product: visibleProductsWhere({ userId }) };
}

/**
 * Item.variantId is an independent FK: its variant may belong to another product (legacy rows can
 * point at another user's private variant). The item is already limited to a visible product, so a
 * variant is kept only when it belongs to that same product and is shared or the caller's own;
 * otherwise the caller drops it. A to-one relation has no filter in Prisma, so the rule of
 * `visibleVariantsWhere` is repeated here: change them together.
 */
export function variantOfItemProduct<T extends Owned & { productId: string }>(
  variant: T | null,
  productId: string,
  userId: string
): T | null {
  if (!variant || variant.productId !== productId) return null;
  return !variant.createdById || variant.createdById === userId ? variant : null;
}

/**
 * Variants among `variantIds` the user may see, mapped to the id of their own product. A variant is
 * visible through that product, never through a snapshot's productId.
 */
export async function visibleVariantProductIds(
  db: Pick<PrismaClient, 'productVariant'>,
  userId: string,
  variantIds: string[]
): Promise<Map<string, string>> {
  if (variantIds.length === 0) return new Map();
  const variants = await db.productVariant.findMany({
    where: { id: { in: variantIds }, ...variantsOfVisibleProductsWhere({ userId }) },
    select: { id: true, productId: true },
  });
  return new Map(variants.map((variant) => [variant.id, variant.productId]));
}

type SnapshotLinks = { productId: string | null; variantId: string | null };

/** A live variant proves its own visibility, not the origin of a detached product. */
export function isVisibleSnapshotVariant(
  item: SnapshotLinks,
  variants: ReadonlyMap<string, string>
) {
  if (item.variantId === null) return false;
  const productId = variants.get(item.variantId);
  return productId !== undefined && (item.productId === null || productId === item.productId);
}

type SnapshotProofs = { productWasOwn: boolean; variantWasVisible: boolean };

/** History and export keep the purchase. Each proof applies only to its own missing link;
 * a non-null link must still pass the live visibility check. Neither proof leaves this function. */
export function visibleSnapshotItems<T extends SnapshotLinks & SnapshotProofs>(
  items: T[],
  products: ReadonlySet<string>,
  variants: ReadonlyMap<string, string>
) {
  return items
    .filter(({ productId }) => productId === null || products.has(productId))
    .map(({ productWasOwn, variantWasVisible, ...item }) => {
      const showVariant =
        item.variantId === null ? variantWasVisible : isVisibleSnapshotVariant(item, variants);
      return {
        ...item,
        ...(item.productId === null &&
          !productWasOwn && {
            productName: '—',
            productNameEn: null,
            productNameEs: null,
            productImageUrl: null,
            imageTextLocale: null,
            localizedImages: null,
            ...('productEmoji' in item && { productEmoji: '' }),
          }),
        ...(!showVariant && {
          variantId: null,
          variantName: null,
          variantNameEn: null,
          variantNameEs: null,
          ...('variantEmoji' in item && { variantEmoji: null }),
        }),
      };
    });
}
