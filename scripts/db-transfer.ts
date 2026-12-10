import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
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

type Catalogue = Prisma.CategoryGetPayload<{ select: typeof categoryFields }>[];
type Product = Catalogue[number]['products'][number];

class TransferError extends Error {}

const commands = ['export-neon', 'import-to-local', 'migrate-data'];
const exportPath = () => join(process.cwd(), 'neon-export.json');

function readCatalogue(source: PrismaClient): Promise<Catalogue> {
  return source.category.findMany({ select: categoryFields, orderBy: { order: 'asc' } });
}

function exportRow(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TransferError('Invalid catalogue export');
  }
  return value as Record<string, unknown>;
}

function catalogueFields(row: Record<string, unknown>) {
  const { id, name, nameEn, emoji, imageUrl, isCustom } = row;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof name !== 'string' ||
    typeof nameEn !== 'string' ||
    typeof emoji !== 'string' ||
    (imageUrl !== null && typeof imageUrl !== 'string') ||
    typeof isCustom !== 'boolean'
  ) {
    throw new TransferError('Invalid catalogue fields in export');
  }
  return { id, name, nameEn, emoji, imageUrl, isCustom };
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
        return { ...catalogueFields(product), isGlobal, createdById };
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

  await target.$transaction(
    async (tx) => {
      // Keep the reference check and the following replacement consistent with concurrent writes.
      await tx.$executeRaw`LOCK TABLE categories, products, product_variants, items, favorites,
      variant_favorites, list_history_items IN SHARE ROW EXCLUSIVE MODE`;
      if ((await tx.user.count({ where: { id: { in: ownerIds } } })) !== ownerIds.length) {
        throw new TransferError('A catalogue owner ID does not exist in the local target');
      }
      const omitted = { id: { notIn: productIds } };
      const referenced = await tx.product.findFirst({
        where: {
          ...omitted,
          OR: [
            { items: { some: {} } },
            { favorites: { some: {} } },
            { historyItems: { some: {} } },
            {
              variants: {
                some: {
                  OR: [
                    { items: { some: {} } },
                    { favorites: { some: {} } },
                    { historyItems: { some: {} } },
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
          'Replacement would remove products referenced by local lists, history or favorites'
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
          const data = { ...product, categoryId };
          await tx.product.upsert({ where: { id: product.id }, create: data, update: data });
        }
      }
      await tx.category.deleteMany({ where: obsolete });
    },
    { timeout: 120_000 }
  );
}

async function importToLocal(target: PrismaClient) {
  const categories = decodeCatalogue(JSON.parse(readFileSync(exportPath(), 'utf8')));
  await replaceCatalogue(target, categories);
}

async function migrateData(target: PrismaClient) {
  const source = new PrismaClient({
    adapter: createPrismaPgAdapter(readTransferSource(process.env)),
  });
  try {
    await replaceCatalogue(target, await readCatalogue(source));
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

  await withLocalTarget(process.env.CLICKMOJI_LOCAL_TARGET, async (connection) => {
    const target = new PrismaClient({ adapter: new PrismaPg(connection) });
    try {
      await (command === 'import-to-local' ? importToLocal(target) : migrateData(target));
    } finally {
      await target.$disconnect();
    }
  });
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
