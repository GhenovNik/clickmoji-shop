import { Prisma } from '@prisma/client';
import { visibleProductsSql, visibleVariantsSql } from '@/lib/product-visibility';

/**
 * The check of everybody who makes a row of a person that points at a product or a variant
 * (AGE-2090, FR-15). A product that other people use stays when its owner deletes it, so the foreign
 * key alone does not tell that the person may still see it.
 *
 * The rows are locked first (FOR KEY SHARE, what the foreign key takes anyway) and read only then,
 * by a second statement: a deletion holds them FOR UPDATE, so it has either ended before this read
 * or waits for the end of the caller's transaction and sees what was made.
 */
export async function lockVisibleCards(
  tx: Prisma.TransactionClient,
  userId: string,
  productIds: string[],
  variantIds: string[] = []
): Promise<{ products: Set<string>; variants: Map<string, string> }> {
  const products = new Set<string>();
  const variants = new Map<string, string>();
  if (productIds.length > 0) {
    const ids = Prisma.join(productIds);
    await tx.$queryRaw`SELECT id FROM products WHERE id IN (${ids}) ORDER BY id FOR KEY SHARE`;
  }
  if (variantIds.length > 0) {
    const ids = Prisma.join(variantIds);
    await tx.$queryRaw`SELECT id FROM product_variants WHERE id IN (${ids})
      ORDER BY id FOR KEY SHARE`;
  }
  if (productIds.length > 0) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM products p
      WHERE p.id IN (${Prisma.join(productIds)}) AND ${visibleProductsSql({ userId })}`;
    for (const { id } of rows) products.add(id);
  }
  if (variantIds.length > 0) {
    const rows = await tx.$queryRaw<{ id: string; productId: string }[]>`
      SELECT v.id, v."productId" FROM product_variants v JOIN products p ON p.id = v."productId"
      WHERE v.id IN (${Prisma.join(variantIds)}) AND ${visibleProductsSql({ userId })}
        AND ${visibleVariantsSql({ userId })}`;
    for (const { id, productId } of rows) variants.set(id, productId);
  }
  return { products, variants };
}
