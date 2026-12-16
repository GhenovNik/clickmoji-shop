import { readFileSync } from 'node:fs';
import type { PrismaClient } from '@prisma/client';
import {
  applyCell,
  hasCompleteBatchFiles,
  readBatchImages,
  type BatchFiles,
  type CellImages,
  type CellPlan,
} from '../../src/lib/services/emoji-batch-import';
import {
  checkAge1919Target,
  checkAppliedCategories,
  checkArchiveReceipt,
  checkCategoryIds,
  checkInitialCategories,
  configuredAge1919Target,
  readAge1919Approval,
  readAge1919Categories,
  readAge1919Context,
  readAge1919Kit,
  readAge1919Receipt,
  readCellLibrary,
  sha256,
  stopAge1919,
} from './age-1919-categories';
import { checkNewImages, readOldImages } from './age-1919-image-proof';

export async function applyAge1919(options: {
  authPath: string;
  approvalPath: string;
  receiptPath: string;
  files: Map<string, BatchFiles>;
  replay: boolean;
  openCatalog: (dsn: string) => Promise<PrismaClient>;
}) {
  const kit = readAge1919Kit();
  const context = readAge1919Context(kit, options.authPath);
  const target = configuredAge1919Target();
  const proof = { ...context, databaseSha256: target.databaseSha256 };
  const approval = readAge1919Approval(options.approvalPath, proof);
  const receipt = readAge1919Receipt(options.receiptPath, proof, approval);
  const imagesByBatch = new Map<string, Map<number, CellImages>>();
  for (const batch of kit.batches) {
    const files = options.files.get(batch.batch);
    if (!files || !hasCompleteBatchFiles(batch, files)) {
      stopAge1919(`Нет полного комплекта файлов ${batch.batch}`);
    }
    imagesByBatch.set(batch.batch, await readBatchImages(batch, files, readFileSync));
  }
  const approvedImages = context.targets.map(({ batch, cell, ref, imageSha256 }) => {
    const images = imagesByBatch.get(batch)?.get(cell.cell);
    if (!images || images.en || sha256(images.ru) !== imageSha256) {
      stopAge1919(`${ref}: нормализованная картинка не совпадает с принятым комплектом`);
    }
    return images;
  });

  const prisma = await options.openCatalog(target.dsn);
  try {
    const result = await prisma.$transaction(
      async (tx) => {
        await checkAge1919Target(tx, target);
        const categories = await readAge1919Categories(tx, context, true);
        checkCategoryIds(categories, receipt.categoryIds);
        await checkArchiveReceipt(tx, context, categories, receipt);

        if (options.replay) {
          return {
            uploaded: 0,
            changed: 0,
            images: await checkAppliedCategories(tx, context, categories),
          };
        }

        checkInitialCategories(context, categories);
        if ((await readCellLibrary(tx, context)).length !== 0) {
          stopAge1919(
            'Для первой записи ни одна из 19 ячеек не должна присутствовать в библиотеке'
          );
        }
        const plans = context.targets.map(({ batch, cell, ref, pin }, i): CellPlan => ({
          batch,
          cell,
          ref,
          images: approvedImages[i],
          batchKind: 'universal',
          stored: {},
          product: {
            kind: 'category',
            categoryId: categories[i].id,
            categoryName: categories[i].name,
          },
          replacement: pin,
        }));

        const { uploadNormalizedEmojiImage } = await import('../../src/lib/services/emoji-assets');
        const { UTApi } = await import('uploadthing/server');
        const utapi = new UTApi();
        const upload = async (imageBuffer: Buffer, productName: string) =>
          (await uploadNormalizedEmojiImage({ imageBuffer, productName, utapi })).imageUrl;
        for (const plan of plans) {
          const result = await applyCell(tx, plan, upload);
          if (result.product !== 'category' || !result.changed || result.uploaded !== 1) {
            stopAge1919(`${plan.ref}: неполный результат или конфликт при записи`);
          }
        }
        const applied = await readAge1919Categories(tx, context);
        checkCategoryIds(applied, receipt.categoryIds);
        await checkAppliedCategories(tx, context, applied);
        return { uploaded: plans.length, changed: plans.length };
      },
      { timeout: 120_000 }
    );
    if (result.images) {
      await readOldImages(context, receipt);
      await checkNewImages(result.images);
    }
    console.log(
      `Applied 19 cells, uploaded ${result.uploaded} files, changed ${result.changed}, conflicts 0.`
    );
  } finally {
    await prisma.$disconnect();
  }
}
