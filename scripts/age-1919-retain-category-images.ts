import { existsSync, linkSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { SafeOperationalError, safeErrorTag } from '../src/lib/services/catalog-image-http';
import {
  archiveRows,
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
  readArchiveEvidence,
  stopAge1919 as stop,
  type RetentionReceipt,
} from './lib/age-1919-categories';
import { checkNewImages, readOldImages } from './lib/age-1919-image-proof';

function publishReceipt(path: string, receipt: RetentionReceipt) {
  // A crash before the link leaves only a private temporary file. The final name never
  // contains a partial receipt and cannot overwrite either a competing receipt or a symlink.
  const temp = mkdtempSync(join(dirname(path), '.age-1919-receipt-'));
  const pending = join(temp, 'receipt.json');
  try {
    writeFileSync(pending, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flush: true });
    linkSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
    rmdirSync(temp);
  }
}

export async function main() {
  const [mode, authPath, receiptPath, approvalPath, ...extra] = process.argv.slice(2);
  if (mode === 'target' && process.argv.length === 3) {
    const target = configuredAge1919Target();
    const db = new PrismaClient({ adapter: createPrismaPgAdapter(target.dsn) });
    try {
      await checkAge1919Target(db, target);
      console.log(target.databaseSha256);
    } finally {
      await db.$disconnect();
    }
    return;
  }
  if (
    !authPath ||
    !receiptPath ||
    extra.length ||
    !((mode === 'pin' && approvalPath) || (mode === 'verify' && !approvalPath))
  ) {
    stop(
      'Использование: age-1919-retain-category-images.ts target | pin <replace-auth.json> <receipt.json> <approval.json> | verify <replace-auth.json> <receipt.json>'
    );
  }

  const context = readAge1919Context(readAge1919Kit(), authPath);
  const target = configuredAge1919Target();
  const proof = { ...context, databaseSha256: target.databaseSha256 };
  const approvalSha256 = approvalPath ? readAge1919Approval(approvalPath, proof) : undefined;
  const existing =
    mode === 'verify' || existsSync(receiptPath)
      ? readAge1919Receipt(receiptPath, proof, approvalSha256)
      : null;

  const db = new PrismaClient({ adapter: createPrismaPgAdapter(target.dsn) });
  try {
    await checkAge1919Target(db, target);
    const initial = await readAge1919Categories(db, context);
    if (mode === 'pin') checkInitialCategories(context, initial);
    const downloads = await readOldImages(context, existing);

    const result = await db.$transaction(async (tx) => {
      await checkAge1919Target(tx, target);
      const categories = await readAge1919Categories(tx, context, true);
      checkCategoryIds(
        categories,
        initial.map(({ id }) => id)
      );
      if (mode === 'pin') checkInitialCategories(context, categories);

      if (existing) {
        checkCategoryIds(categories, existing.categoryIds);
        await checkArchiveReceipt(tx, context, categories, existing);
        return mode === 'verify'
          ? { images: await checkAppliedCategories(tx, context, categories) }
          : {};
      }

      await tx.emojiLibraryItem.createMany({
        data: archiveRows(context, categories),
        skipDuplicates: true,
      });
      const evidence = await readArchiveEvidence(tx, context, categories);
      return {
        receipt: {
          authSha256: proof.authSha256,
          kitSha256: proof.kitSha256,
          databaseSha256: proof.databaseSha256,
          approvalSha256: approvalSha256!,
          categoryIds: categories.map(({ id }) => id),
          retained: evidence.map((row, i) => ({ ...row, ...downloads[i] })),
        },
      };
    });

    if (result.receipt) publishReceipt(receiptPath, result.receipt);
    if (result.images) await checkNewImages(result.images);
    const gone = downloads.filter(({ status }) => status !== 200).length;
    const bindings = mode === 'verify' ? ', 19/19 новых привязок подтверждены' : '';
    console.log(
      `AGE-1919 ${mode}: ${5 - gone} из 5 прежних картинок читаются, ${gone} удалены из хранилища, 5/5 независимых ссылок подтверждены${bindings}`
    );
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith('age-1919-retain-category-images.ts')) {
  main().catch((error: unknown) => {
    const reason = error instanceof SafeOperationalError ? error.message : safeErrorTag(error);
    console.error(`AGE-1919: остановка у куратора (${reason})`);
    process.exitCode = 1;
  });
}
