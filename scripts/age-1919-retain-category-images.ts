import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import {
  probeImageUrl,
  SafeOperationalError,
  safeErrorTag,
} from '../src/lib/services/catalog-image-http';
import {
  archiveRows,
  checkAppliedCategories,
  checkArchiveReceipt,
  checkCategoryIds,
  checkInitialCategories,
  readAge1919Approval,
  readAge1919Categories,
  readAge1919Context,
  readAge1919Kit,
  readAge1919Receipt,
  readArchiveEvidence,
  stopAge1919 as stop,
  type OldImageProof,
  type RetentionReceipt,
} from './lib/age-1919-categories';

async function readOldImage(name: string, url: string): Promise<OldImageProof> {
  const digest = createHash('sha256');
  const result = await probeImageUrl(url, {
    requireHttps: true,
    fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method !== 'GET' || response.status !== 200 || !response.body) return response;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            digest.update(chunk);
            controller.enqueue(chunk);
          },
        })
      );
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
  if (!result.ok)
    stop(
      `${name}: прежняя картинка не подтверждена (${result.kind}, HTTP ${result.status ?? 'UNKNOWN'})`
    );
  return { status: result.status, contentType: result.contentType, sha256: digest.digest('hex') };
}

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

function checkDownloads(receipt: RetentionReceipt, downloads: OldImageProof[]) {
  if (
    downloads.some(
      ({ status, contentType, sha256 }, i) =>
        receipt.retained[i].status !== status ||
        receipt.retained[i].contentType !== contentType ||
        receipt.retained[i].sha256 !== sha256
    )
  )
    stop('Содержимое или HTTP-метаданные прежних URL расходятся с квитанцией');
}

export async function main() {
  const [mode, authPath, receiptPath, approvalPath, ...extra] = process.argv.slice(2);
  if (
    !authPath ||
    !receiptPath ||
    extra.length ||
    !((mode === 'pin' && approvalPath) || (mode === 'verify' && !approvalPath))
  ) {
    stop(
      'Использование: age-1919-retain-category-images.ts pin <replace-auth.json> <receipt.json> <approval.json> | verify <replace-auth.json> <receipt.json>'
    );
  }

  const context = readAge1919Context(readAge1919Kit(), authPath);
  const approvalSha256 = approvalPath ? readAge1919Approval(approvalPath, context) : undefined;
  const existing =
    mode === 'verify' || existsSync(receiptPath)
      ? readAge1919Receipt(receiptPath, context, approvalSha256)
      : null;

  const db = new PrismaClient({ adapter: createPrismaPgAdapter() });
  try {
    const initial = await readAge1919Categories(db, context);
    if (mode === 'pin') checkInitialCategories(context, initial);
    const downloads = await Promise.all(
      context.pins.map(({ name, expectedImageUrl }) => readOldImage(name, expectedImageUrl))
    );
    if (existing) checkDownloads(existing, downloads);

    const receipt = await db.$transaction(async (tx) => {
      const categories = await readAge1919Categories(tx, context, true);
      checkCategoryIds(
        categories,
        initial.map(({ id }) => id)
      );
      if (mode === 'pin') checkInitialCategories(context, categories);

      if (existing) {
        checkCategoryIds(categories, existing.categoryIds);
        await checkArchiveReceipt(tx, context, categories, existing);
        if (mode === 'verify') await checkAppliedCategories(tx, context, categories);
        return null;
      }

      await tx.emojiLibraryItem.createMany({
        data: archiveRows(context, categories),
        skipDuplicates: true,
      });
      const evidence = await readArchiveEvidence(tx, context, categories);
      return {
        authSha256: context.authSha256,
        kitSha256: context.kitSha256,
        databaseSha256: context.databaseSha256,
        approvalSha256: approvalSha256!,
        categoryIds: categories.map(({ id }) => id),
        retained: evidence.map((row, i) => ({ ...row, ...downloads[i] })),
      };
    });

    if (receipt) publishReceipt(receiptPath, receipt);
    const bindings = mode === 'verify' ? ', 19/19 новых привязок подтверждены' : '';
    console.log(
      `AGE-1919 ${mode}: 5/5 прежних URL читаются, 5/5 независимых ссылок подтверждены${bindings}`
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
