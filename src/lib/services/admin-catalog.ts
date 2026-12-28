import type { Prisma } from '@prisma/client';
import {
  SHARED_VARIANTS,
  SHARED_VARIANTS_SQL,
  visibleProductsSql,
  visibleProductsWhere,
} from '@/lib/product-visibility';

type Tx = Prisma.TransactionClient;

// FK inserts need KEY SHARE on their target. Take UPDATE on the parent first (also stops new
// variants), then on its variants in id order. Ask about references in a *later* statement at
// READ COMMITTED: a writer we waited for may have committed after the lock statement began.
export async function lockSharedProduct(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM products p WHERE p.id = ${id} AND ${visibleProductsSql({ userId: null })}
    FOR UPDATE`;
  return rows.length !== 0;
}

export async function lockSharedVariants(tx: Tx, productId: string) {
  await tx.$queryRaw`
    SELECT v.id FROM product_variants v
    WHERE v."productId" = ${productId} AND ${SHARED_VARIANTS_SQL}
    ORDER BY v.id FOR UPDATE`;
}

// These four reverse relations exist independently on each table. In particular, an old item
// can name a variant without naming its actual parent, and history may have no product id.
const references = [
  { items: { some: {} } },
  { familyItems: { some: {} } },
  { favorites: { some: {} } },
  { historyItems: { some: {} } },
];

export async function productInUse(tx: Tx, productId: string) {
  return tx.product.findFirst({
    where: {
      id: productId,
      ...visibleProductsWhere({ userId: null }),
      AND: {
        OR: [
          ...references,
          { personalEmoji: { isNot: null } },
          { variants: { some: { OR: [{ NOT: SHARED_VARIANTS }, ...references] } } },
        ],
      },
    },
    select: { id: true },
  });
}

export async function variantInUse(tx: Tx, productId: string, ids: string[]) {
  return tx.productVariant.findFirst({
    where: { productId, id: { in: ids }, ...SHARED_VARIANTS, OR: references },
    select: { id: true },
  });
}
