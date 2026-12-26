import type { Prisma, PrismaClient } from '@prisma/client';
import { SHARED_VARIANTS } from '@/lib/product-visibility';
import { productPictureUrls, type ProductPicture } from '@/lib/product-image';

// What the shared catalogue still shows with a placeholder (AGE-1979, FR-16). An own picture is a
// filled main address or at least one filled localized address. A variant that shows the picture
// of its product has no own picture.

type Row = { id: string; name: string; nameEn: string };
type CategoryGaps = { name: string; nameEn: string; products: Row[]; variants: Row[] };
export type MissingPicturesReport = {
  products: { total: number; missing: number };
  variants: { total: number; missing: number };
  categories: CategoryGaps[];
};

export class IncompleteReadError extends Error {
  readonly code = 'INCOMPLETE_READ';
}

/** PostgreSQL itself refuses a write inside, whatever the role may do. */
export function readOnlyTransaction<T>(
  db: PrismaClient,
  run: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return run(tx);
    },
    // One snapshot, so the totals and the rows describe the same catalogue.
    { isolationLevel: 'RepeatableRead', timeout: 60_000 }
  );
}

const PICTURE = { imageUrl: true, localizedImages: true } as const;
const NAMES = { id: true, name: true, nameEn: true } as const;
const hasOwnPicture = (picture: ProductPicture) => productPictureUrls(picture).length > 0;

export function readMissingPictures(db: PrismaClient): Promise<MissingPicturesReport> {
  return readOnlyTransaction(db, async (tx) => {
    const shared = { isGlobal: true };
    const products = await tx.product.count({ where: shared });
    const variants = await tx.productVariant.count({
      where: { product: shared, ...SHARED_VARIANTS },
    });
    const rows = await tx.category.findMany({
      orderBy: { order: 'asc' },
      select: {
        name: true,
        nameEn: true,
        products: {
          where: shared,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: {
            ...NAMES,
            ...PICTURE,
            variants: {
              where: SHARED_VARIANTS,
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              select: { ...NAMES, ...PICTURE },
            },
          },
        },
      },
    });

    let readProducts = 0;
    let readVariants = 0;
    const categories = rows.map(({ name, nameEn, products: own }): CategoryGaps => {
      readProducts += own.length;
      readVariants += own.reduce((sum, product) => sum + product.variants.length, 0);
      return {
        name,
        nameEn,
        products: own.filter((product) => !hasOwnPicture(product)),
        variants: own.flatMap((product) =>
          product.variants
            .filter((variant) => !hasOwnPicture(variant))
            .map((variant) => ({
              id: variant.id,
              name: `${product.name} (${variant.name})`,
              nameEn: `${product.nameEn} (${variant.nameEn})`,
            }))
        ),
      };
    });
    if (readProducts !== products || readVariants !== variants) {
      throw new IncompleteReadError('The catalogue was not read completely');
    }
    const missing = (key: 'products' | 'variants') =>
      categories.reduce((sum, category) => sum + category[key].length, 0);
    return {
      products: { total: products, missing: missing('products') },
      variants: { total: variants, missing: missing('variants') },
      categories: categories.filter((one) => one.products.length + one.variants.length > 0),
    };
  });
}

// Names are data: they may not start a heading, a list or a link of their own.
const plain = (value: string) => value.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>#|]/g, '\\$&');
const line = ({ id, name, nameEn }: Row) => `- ${plain(name)} / ${plain(nameEn)} — \`${id}\``;

export function formatMissingPictures(report: MissingPicturesReport): string {
  const { products, variants, categories } = report;
  return [
    '# Shared catalogue: no own picture',
    '',
    `- Products: ${products.missing} of ${products.total}`,
    `- Variants: ${variants.missing} of ${variants.total}`,
    ...categories.flatMap((category) => [
      '',
      `## ${plain(category.name)} / ${plain(category.nameEn)}`,
      ...(category.products.length > 0
        ? ['', `Products: ${category.products.length}`, '', ...category.products.map(line)]
        : []),
      ...(category.variants.length > 0
        ? ['', `Variants: ${category.variants.length}`, '', ...category.variants.map(line)]
        : []),
    ]),
    '',
  ].join('\n');
}
