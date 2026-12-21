import { readFileSync } from 'node:fs';
import type { PrismaClient } from '@prisma/client';
import {
  isStorefrontImageUrl,
  SafeOperationalError,
  safeErrorTag,
} from '../../src/lib/services/catalog-image-http';
import {
  hasCompleteBatchFiles,
  libraryTags,
  readBatchImages,
  type BatchFiles,
  type CellImages,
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
  storageKey,
} from './age-1919-categories';
import { checkNewImages, readOldImages } from './age-1919-image-proof';

function stopWithUnboundNote(uploadedCount: number, error: unknown): never {
  const reason = error instanceof SafeOperationalError ? error.message : safeErrorTag(error);
  if (uploadedCount <= 0) {
    if (error instanceof SafeOperationalError) throw error;
    stopAge1919(reason);
  }
  stopAge1919(
    `${reason} (загружено файлов без привязки: ${uploadedCount}; удаление не выполняется)`
  );
}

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
    if (options.replay) {
      const images = await prisma.$transaction(
        async (tx) => {
          await checkAge1919Target(tx, target);
          const categories = await readAge1919Categories(tx, context, true);
          checkCategoryIds(categories, receipt.categoryIds);
          await checkArchiveReceipt(tx, context, categories, receipt, true);
          return checkAppliedCategories(tx, context, categories);
        },
        { timeout: 30_000 }
      );
      await readOldImages(context, receipt);
      await checkNewImages(images);
      console.log('Applied 19 cells, uploaded 0 files, changed 0, conflicts 0.');
      return;
    }

    // Read-only precheck outside any transaction: refuse an invalid run before any upload or HTTP.
    await checkAge1919Target(prisma, target);
    const initial = await readAge1919Categories(prisma, context, false);
    checkCategoryIds(initial, receipt.categoryIds);
    await checkArchiveReceipt(prisma, context, initial, receipt, false);
    checkInitialCategories(context, initial);
    if ((await readCellLibrary(prisma, context)).length !== 0) {
      stopAge1919('Для первой записи ни одна из 19 ячеек не должна присутствовать в библиотеке');
    }

    // Verify all 5 old URLs before uploading any new object.
    await readOldImages(context, receipt);

    // Upload all 19 objects and verify their exact published URLs/bytes outside any transaction.
    const { uploadNormalizedEmojiImage } = await import('../../src/lib/services/emoji-assets');
    const { UTApi } = await import('uploadthing/server');
    const utapi = new UTApi();
    const usedKeys = new Set(context.pins.map(({ key }) => key));
    const prepared: { name: string; url: string; key: string; imageSha256: string }[] = [];
    let uploadedCount = 0;

    for (const [i, { cell, ref, imageSha256 }] of context.targets.entries()) {
      let uploadedUrl: unknown;
      try {
        uploadedUrl = (
          await uploadNormalizedEmojiImage({
            imageBuffer: approvedImages[i].ru,
            productName: cell.name,
            utapi,
          })
        )?.imageUrl;
      } catch (error) {
        stopWithUnboundNote(uploadedCount, error);
      }
      if (typeof uploadedUrl === 'string') uploadedCount += 1;
      const key = typeof uploadedUrl === 'string' ? storageKey(uploadedUrl) : null;
      if (
        typeof uploadedUrl !== 'string' ||
        !isStorefrontImageUrl(uploadedUrl) ||
        !key ||
        usedKeys.has(key)
      ) {
        stopWithUnboundNote(
          uploadedCount,
          new SafeOperationalError(
            'AGE_1919_RETENTION',
            `${ref}: загрузчик вернул недопустимый или повторяющийся URL/ключ`
          )
        );
      }
      usedKeys.add(key);
      prepared.push({ name: cell.name, url: uploadedUrl, key, imageSha256 });
    }

    try {
      await checkNewImages(prepared);
    } catch (error) {
      stopWithUnboundNote(uploadedCount, error);
    }

    // Short locked transaction: no HTTP, no uploads, no silent adoption of competing library rows.
    try {
      await prisma.$transaction(
        async (tx) => {
          await checkAge1919Target(tx, target);
          const categories = await readAge1919Categories(tx, context, true);
          checkCategoryIds(categories, receipt.categoryIds);
          await checkArchiveReceipt(tx, context, categories, receipt, true);
          checkInitialCategories(context, categories);
          if ((await readCellLibrary(tx, context)).length !== 0) {
            stopAge1919(
              'Для первой записи ни одна из 19 ячеек не должна присутствовать в библиотеке'
            );
          }
          for (const [i, { cell, ref, pin }] of context.targets.entries()) {
            const verified = prepared[i];
            await tx.emojiLibraryItem.create({
              data: {
                sourceRef: ref,
                groupKey: ref,
                name: cell.name,
                nameEn: cell.nameEn,
                tags: libraryTags(cell),
                source: 'batch',
                locale: null,
                imageUrl: verified.url,
              },
            });
            const where = pin
              ? {
                  id: categories[i].id,
                  imageUrl: pin.expectedImageUrl,
                  isCustom: pin.expectedIsCustom,
                }
              : { id: categories[i].id, imageUrl: null, isCustom: false };
            const { count } = await tx.category.updateMany({
              where,
              data: { isCustom: true, imageUrl: verified.url },
            });
            if (count !== 1) {
              stopAge1919(`${ref}: категория изменилась перед записью`);
            }
          }
          const applied = await readAge1919Categories(tx, context);
          checkCategoryIds(applied, receipt.categoryIds);
          const checked = await checkAppliedCategories(tx, context, applied);
          if (
            checked.some(
              (row, i) =>
                row.url !== prepared[i].url ||
                row.key !== prepared[i].key ||
                row.imageSha256 !== prepared[i].imageSha256
            )
          ) {
            stopAge1919('Записанные URL или ключи не совпадают с проверенными объектами');
          }
        },
        { timeout: 30_000 }
      );
    } catch (error) {
      stopWithUnboundNote(uploadedCount, error);
    }

    console.log(
      `Applied 19 cells, uploaded ${prepared.length} files, changed ${prepared.length}, conflicts 0.`
    );
  } finally {
    await prisma.$disconnect();
  }
}
