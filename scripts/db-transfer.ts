import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { namesPersonalPicture, personalPicturePath } from '../src/lib/personal-picture-path';
import { legacyEnglishOf } from '../src/lib/picture-storage';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { LocalTargetError, withLocalTarget } from './db-target';
import { readTransferSource, TransferConfigError } from './db-transfer-config';

const productFields = {
  id: true,
  name: true,
  nameEn: true,
  emoji: true,
  isCustom: true,
  imageUrl: true,
  imageTextLocale: true,
  localizedImages: true,
  imageUrlEn: true,
  isGlobal: true,
  createdById: true,
} as const satisfies Prisma.ProductSelect;
const categoryFields = {
  id: true,
  name: true,
  nameEn: true,
  emoji: true,
  order: true,
  isCustom: true,
  imageUrl: true,
  products: { select: productFields },
} as const satisfies Prisma.CategorySelect;

// Absent when the source has no Spanish column: the target then keeps the name it has.
type SpanishName = { nameEs?: string | null };
type SourceProduct = Prisma.ProductGetPayload<{ select: typeof productFields }> & SpanishName;
type SourceCategory = Omit<
  Prisma.CategoryGetPayload<{ select: typeof categoryFields }>,
  'products'
> &
  SpanishName & { products: SourceProduct[] };
type Product = Omit<SourceProduct, 'localizedImages'> & {
  localizedImages: Record<string, string> | null;
};
type Catalogue = (Omit<SourceCategory, 'products'> & { products: Product[] })[];

// `NOT contains` alone would also leave out every product without a picture.
const WITHOUT_PERSONAL_PICTURE = {
  OR: [{ imageUrl: null }, { NOT: { imageUrl: { contains: personalPicturePath('') } } }],
} satisfies Prisma.ProductWhereInput;

class TransferError extends Error {}

const commands = ['export-neon', 'import-to-local', 'migrate-data'];
const exportPath = () => join(process.cwd(), 'neon-export.json');

async function readCatalogue(source: PrismaClient): Promise<SourceCategory[]> {
  // A source from before AGE-2095 has no Spanish columns, one from before AGE-2097 no family of a
  // product, and asking for a missing column fails the read.
  const columns = await source.$queryRaw<{ table: string; column: string }[]>`
    SELECT table_name AS table, column_name AS column FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name IN ('nameEs', 'familyId')
      AND table_name IN ('categories', 'products')`;
  const has = (name: string, column = 'nameEs') =>
    columns.some((row) => row.table === name && row.column === column);
  return source.category.findMany({
    select: {
      ...categoryFields,
      ...(has('categories') && { nameEs: true }),
      products: {
        // The products of a family belong to its members and never leave their database, and neither
        // does a product with a personal picture: the picture is only there.
        where: {
          ...(has('products', 'familyId') && { familyId: null }),
          ...WITHOUT_PERSONAL_PICTURE,
        },
        select: { ...productFields, ...(has('products') && { nameEs: true }) },
      },
    },
    orderBy: { order: 'asc' },
  });
}

function exportRow(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TransferError('Invalid catalogue export');
  }
  return value as Record<string, unknown>;
}

function catalogueFields(row: Record<string, unknown>) {
  const { id, name, nameEn, nameEs, emoji, imageUrl, isCustom } = row;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof name !== 'string' ||
    typeof nameEn !== 'string' ||
    (nameEs !== undefined && nameEs !== null && typeof nameEs !== 'string') ||
    typeof emoji !== 'string' ||
    (imageUrl !== null && typeof imageUrl !== 'string') ||
    typeof isCustom !== 'boolean'
  ) {
    throw new TransferError('Invalid catalogue fields in export');
  }
  return {
    id,
    name,
    nameEn,
    ...(nameEs !== undefined && { nameEs }),
    emoji,
    imageUrl,
    isCustom,
  };
}

function isLocalizedImageMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([locale, url]) => locale !== '__proto__' && typeof url === 'string' && !!url.trim()
    )
  );
}

function imageMetadata(product: Record<string, unknown>) {
  const { imageTextLocale, localizedImages, imageUrlEn, imageUrl } = product;
  if (namesPersonalPicture(imageUrl, localizedImages)) {
    throw new TransferError('The export has the address of a personal picture. Export again.');
  }
  if (
    (imageTextLocale !== null && typeof imageTextLocale !== 'string') ||
    (localizedImages !== null && !isLocalizedImageMap(localizedImages)) ||
    (imageUrlEn !== null && typeof imageUrlEn !== 'string')
  ) {
    throw new TransferError('Invalid or missing product image metadata. Export again.');
  }
  if (imageUrlEn !== legacyEnglishOf(localizedImages ?? {})) {
    throw new TransferError('Product legacy English image does not match the localized image');
  }
  return { imageTextLocale, localizedImages, imageUrlEn };
}

function decodeCatalogue(value: unknown): Catalogue {
  const { categories } = exportRow(value);
  if (!Array.isArray(categories)) throw new TransferError('Invalid catalogue export');
  return categories.map((entry) => {
    const row = exportRow(entry);
    const { order, products } = row;
    if (typeof order !== 'number' || !Number.isInteger(order) || !Array.isArray(products)) {
      throw new TransferError('Invalid category in export');
    }
    return {
      ...catalogueFields(row),
      order,
      products: products.map((entry): Product => {
        const product = exportRow(entry);
        const { isGlobal, createdById } = product;
        if (
          typeof isGlobal !== 'boolean' ||
          (createdById !== null && (typeof createdById !== 'string' || !createdById))
        ) {
          throw new TransferError(
            'Export lacks explicit product visibility or ownership. Export again.'
          );
        }
        return { ...catalogueFields(product), ...imageMetadata(product), isGlobal, createdById };
      }),
    };
  });
}

async function exportNeon() {
  const source = new PrismaClient({ adapter: createPrismaPgAdapter() });
  try {
    const categories = await readCatalogue(source);
    const path = exportPath();
    const partial = `${path}.${randomUUID()}.partial`;
    try {
      writeFileSync(partial, JSON.stringify({ categories }, null, 2), { mode: 0o600, flag: 'wx' });
      renameSync(partial, path);
    } finally {
      rmSync(partial, { force: true });
    }
    console.log(`Exported ${categories.length} categories to neon-export.json`);
  } finally {
    await source.$disconnect();
  }
}

async function replaceCatalogue(target: PrismaClient, categories: Catalogue) {
  const products = categories.flatMap(({ products }) => products);
  const categoryIds = categories.map(({ id }) => id);
  const productIds = products.map(({ id }) => id);
  if (
    new Set(categoryIds).size !== categoryIds.length ||
    new Set(productIds).size !== productIds.length
  ) {
    throw new TransferError('Catalogue has duplicate category or product IDs');
  }
  if (products.some(({ isGlobal, createdById }) => !isGlobal && !createdById)) {
    throw new TransferError('A private product has no stable owner ID');
  }
  const ownerIds = [
    ...new Set(products.flatMap(({ createdById }) => (createdById ? [createdById] : []))),
  ];
  const incomingById = new Map(products.map((product) => [product.id, product]));

  await target.$transaction(
    async (tx) => {
      // Keep the reference check and the following replacement consistent with concurrent writes.
      await tx.$executeRaw`LOCK TABLE categories, products, product_variants, items, favorites,
      variant_favorites, list_history_items, family_items IN SHARE ROW EXCLUSIVE MODE`;
      if ((await tx.user.count({ where: { id: { in: ownerIds } } })) !== ownerIds.length) {
        throw new TransferError('A catalogue owner ID does not exist in the local target');
      }
      // Equal-ID variants stay attached to the product and inherit its visibility.
      const privateVariantImages = await tx.product.findMany({
        where: {
          id: { in: productIds },
          isGlobal: false,
          variants: {
            some: {
              OR: [
                { imageUrl: { not: null } },
                { imageUrlEn: { not: null } },
                { localizedImages: { not: Prisma.AnyNull } },
              ],
            },
          },
        },
        select: { id: true, createdById: true },
      });
      if (
        privateVariantImages.some(({ id, createdById }) => {
          const incoming = incomingById.get(id)!;
          return incoming.isGlobal || incoming.createdById !== createdById;
        })
      ) {
        throw new TransferError('Replacement would expose retained private variant images');
      }
      const personal = await tx.product.count({
        where: { id: { in: productIds }, NOT: WITHOUT_PERSONAL_PICTURE },
      });
      if (personal > 0) {
        throw new TransferError('Replacement would overwrite a product with a personal picture');
      }
      // The products of the families in the target, and those with a personal picture, are neither
      // replaced nor removed.
      const omitted = { id: { notIn: productIds }, familyId: null, AND: WITHOUT_PERSONAL_PICTURE };
      const referenced = await tx.product.findFirst({
        where: {
          ...omitted,
          OR: [
            { items: { some: {} } },
            { favorites: { some: {} } },
            { historyItems: { some: {} } },
            { familyItems: { some: {} } },
            // An own variant of a person would be deleted with the product.
            { variants: { some: { createdById: { not: null } } } },
            {
              variants: {
                some: {
                  OR: [
                    { items: { some: {} } },
                    { favorites: { some: {} } },
                    { historyItems: { some: {} } },
                    { familyItems: { some: {} } },
                  ],
                },
              },
            },
          ],
        },
        select: { id: true },
      });
      if (referenced)
        throw new TransferError(
          'Replacement would remove products referenced by local lists, family lists, history or favorites, or with own variants of people'
        );

      await tx.product.deleteMany({ where: omitted });
      const obsolete = { id: { notIn: categoryIds } };
      await tx.category.deleteMany({ where: { ...obsolete, products: { none: {} } } });
      const existing = await tx.category.findMany({
        select: { id: true, name: true, order: true },
      });
      const finalNameOwners = new Map(categories.map(({ name, id }) => [name, id]));
      const finalOrderOwners = new Map(categories.map(({ order, id }) => [order, id]));
      const usedNames = new Set([...finalNameOwners.keys(), ...existing.map(({ name }) => name)]);
      const usedOrders = new Set([
        ...finalOrderOwners.keys(),
        ...existing.map(({ order }) => order),
      ]);
      let temporaryNameIndex = 0;
      let temporaryOrder = -2_147_483_648; // PostgreSQL integer minimum.

      // Vacate conflicting unique keys before assigning any final ones. An obsolete category
      // can still hold products that must keep their IDs and move to a different category.
      for (const { id, name, order } of existing) {
        const nameOwner = finalNameOwners.get(name);
        const orderOwner = finalOrderOwners.get(order);
        if (
          (nameOwner === undefined || nameOwner === id) &&
          (orderOwner === undefined || orderOwner === id)
        )
          continue;

        let temporaryName: string;
        do {
          temporaryName = `__clickmoji_transfer_${temporaryNameIndex++}`;
        } while (usedNames.has(temporaryName));
        while (usedOrders.has(temporaryOrder)) temporaryOrder++;
        await tx.category.update({
          where: { id },
          data: { name: temporaryName, order: temporaryOrder++ },
        });
      }
      for (const { products: _products, ...category } of categories) {
        await tx.category.upsert({
          where: { id: category.id },
          create: category,
          update: category,
        });
      }
      for (const { id: categoryId, products } of categories) {
        for (const product of products) {
          const data = {
            ...product,
            categoryId,
            localizedImages: product.localizedImages ?? Prisma.DbNull,
          };
          await tx.product.upsert({ where: { id: product.id }, create: data, update: data });
        }
      }
      // Every other product was moved or removed above, so only a category that a family product
      // or one with a personal picture uses is left. It stays as it was: a replacement that needs its
      // name is refused instead.
      await tx.category.deleteMany({ where: { ...obsolete, products: { none: {} } } });
      const retained = existing.filter(({ id }) => !categoryIds.includes(id));
      const last = Math.max(0, ...existing.map(({ order }) => order), ...finalOrderOwners.keys());
      for (const [index, { id, name, order }] of retained.entries()) {
        if ((await tx.category.count({ where: { id } })) === 0) continue;
        if (finalNameOwners.has(name)) {
          throw new TransferError(
            'Replacement would rename a category that a family product uses, or one with a personal picture'
          );
        }
        const free = finalOrderOwners.has(order) ? last + 1 + index : order;
        await tx.category.update({ where: { id }, data: { name, order: free } });
      }
    },
    { timeout: 120_000 }
  );
}

async function readMigrationCatalogue() {
  const source = new PrismaClient({
    adapter: createPrismaPgAdapter(readTransferSource(process.env)),
  });
  try {
    return decodeCatalogue({ categories: await readCatalogue(source) });
  } finally {
    await source.$disconnect();
  }
}

async function main() {
  const command = process.argv[2];
  if (!command || command === '--help' || !commands.includes(command)) {
    console.log(`Usage: tsx scripts/db-transfer.ts <${commands.join('|')}>`);
    process.exitCode = command && command !== '--help' ? 1 : 0;
    return;
  }
  if (command === 'export-neon') {
    await exportNeon();
    return;
  }

  let committed = false;
  try {
    await withLocalTarget(process.env.CLICKMOJI_LOCAL_TARGET, async (connection) => {
      const categories =
        command === 'import-to-local'
          ? decodeCatalogue(JSON.parse(readFileSync(exportPath(), 'utf8')))
          : await readMigrationCatalogue();
      const target = new PrismaClient({ adapter: new PrismaPg(connection) });
      try {
        await replaceCatalogue(target, categories);
        committed = true;
      } finally {
        await target.$disconnect();
      }
    });
  } catch (error) {
    if (committed) {
      throw new TransferError(
        'Catalogue replacement committed; local cleanup failed. Check the target before retrying.'
      );
    }
    throw error;
  }
  console.log('Catalogue replacement completed');
}

main().catch((error) => {
  console.error(
    error instanceof TransferError ||
      error instanceof LocalTargetError ||
      error instanceof TransferConfigError
      ? error.message
      : error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code)
        ? `Database transfer failed (${error.code})`
        : 'Database transfer failed'
  );
  process.exitCode = 1;
});
