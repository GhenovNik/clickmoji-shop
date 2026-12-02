import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ManifestBatch } from '../src/lib/services/emoji-batch-import';
import { assertNoPendingRebuild } from './emoji-import';
import { REASON_TEXT } from './lib/emoji-acceptance';
import { VISION_OCR_SCRIPT, visionOcrRecognizer } from './lib/emoji-acceptance-ocr';
import { runAcceptance, validateAttempt } from './lib/emoji-acceptance-run';

// Offline acceptance of one generation attempt (AGE-1465, #179). Nothing is generated, uploaded or
// written to the catalogue; the OCR is the local Apple Vision through swift.
//   npx tsx scripts/emoji-acceptance.ts --dir <attempt-folder> [--attempt 1|2|3] [--batch 001,101,text-001]
//       [--accept-dir <folder>] [--review-dir <folder>] [--report <file.json>] [--manifest <file>]
// Exit codes: 0 — the check ran (see decisions in the report); 3 — Apple Vision/Swift is unavailable,
// the check is blocked and nothing was copied; 1 — a failure before the check (bad arguments, a pending
// rebuild, an unknown batch, a non-empty --accept-dir for an accepted batch).

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} нужен аргумент`);
  return value;
}

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(process.env.HOME ?? '', path.slice(2)) : path;
}

function batchIds(value: string): string[] {
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => (/^(batch|text)-/.test(id) ? id : `batch-${id.padStart(3, '0')}`));
  if (!ids.length) throw new Error('--batch: нужен хотя бы один ID');
  return ids;
}

async function main(): Promise<number> {
  const allowed = new Set([
    '--dir',
    '--attempt',
    '--batch',
    '--accept-dir',
    '--review-dir',
    '--report',
    '--manifest',
  ]);
  for (let i = 2; i < process.argv.length; i += 2) {
    if (!allowed.has(process.argv[i])) throw new Error(`Неизвестный аргумент: ${process.argv[i]}`);
    if (!process.argv[i + 1] || process.argv[i + 1].startsWith('--'))
      throw new Error(`${process.argv[i]} нужен аргумент`);
  }
  const dirArg = argument('--dir');
  if (!dirArg) throw new Error('--dir <папка попытки> обязателен');
  const dir = resolve(expandHome(dirArg));
  if (!statSync(dir).isDirectory()) throw new Error('--dir должен быть существующей папкой');
  const attempt = validateAttempt(Number(argument('--attempt') ?? '1'));
  const acceptArg = argument('--accept-dir');
  const acceptDir = acceptArg ? resolve(expandHome(acceptArg)) : undefined;
  const reviewDir = resolve(expandHome(argument('--review-dir') ?? join(dir, 'acceptance-review')));
  const reportPath = resolve(
    expandHome(argument('--report') ?? join(dir, 'acceptance-report.json'))
  );
  const manifestPath = argument('--manifest') ?? 'docs/emoji-batches/manifest.json';
  const only = argument('--batch');

  assertNoPendingRebuild();
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ManifestBatch[];

  const report = await runAcceptance({
    dir,
    manifest,
    manifestPath,
    batchIds: only ? batchIds(only) : undefined,
    attempt,
    acceptDir,
    reviewDir,
    reportPath,
    ocr: visionOcrRecognizer({ workDir: join(reviewDir, 'ocr'), script: VISION_OCR_SCRIPT }),
    ocrName: 'apple-vision (swift)',
  });

  const failures = report.failures.map(
    (failure) =>
      `${failure.batch} #${failure.cell} ${failure.locale}: ${failure.reason} (${REASON_TEXT[failure.reason]})`
  );
  console.log(
    `Попытка ${report.attempt}; проверено пачек ${report.batches.length}; статус: ${report.status}`
  );
  console.log(`Принято: ${report.accepted.join(', ') || '—'}`);
  console.log(`Повтор (только забракованные пачки): ${report.retry.join(', ') || '—'}`);
  console.log(`Ручной список (после последней попытки): ${report.manual.join(', ') || '—'}`);
  if (report.ocrError) console.log(`OCR: ${report.ocrError}`);
  for (const line of failures) console.log(`  брак: ${line}`);
  console.log(`Отчёт: ${reportPath}`);
  console.log(`Просмотр: ${join(reviewDir, 'index.html')}`);
  if (acceptDir) {
    console.log(
      report.status === 'ok'
        ? `Скопировано в ${acceptDir}: ${report.copied.length} файлов`
        : 'В --accept-dir ничего не скопировано: проверка заблокирована'
    );
  }
  return report.status === 'blocked-ocr-unavailable' ? 3 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
