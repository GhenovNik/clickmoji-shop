import type { PrismaClient } from '@prisma/client';

// The pictures a file-deleting command must still honour although the application no longer reads
// them: the legacy English columns (AGE-1667 Ya3): `products.imageUrlEn`, `product_variants.imageUrlEn`
// and `list_history_items.productImageUrlEn`. A row written by a release that predates the picture
// dictionary may reference a file only there. The runtime (`src/lib/services/stored-image-references.ts`)
// does not read the columns; file deletion does, until Ya6 drops them. A failed read throws:
// the cleanup stops instead of judging a file unused.
type Reader = Pick<PrismaClient, 'product' | 'productVariant' | 'listHistoryItem'>;

export async function legacyEnglishReferences(prisma: Reader): Promise<string[]> {
  const [products, variants, history] = await Promise.all([
    prisma.product.findMany({
      where: { imageUrlEn: { not: null } },
      select: { imageUrlEn: true },
    }),
    prisma.productVariant.findMany({
      where: { imageUrlEn: { not: null } },
      select: { imageUrlEn: true },
    }),
    prisma.listHistoryItem.findMany({
      where: { productImageUrlEn: { not: null } },
      select: { productImageUrlEn: true },
    }),
  ]);
  return [
    ...products.map((row) => row.imageUrlEn),
    ...variants.map((row) => row.imageUrlEn),
    ...history.map((row) => row.productImageUrlEn),
  ].flatMap((url) => (url ? [url] : []));
}
