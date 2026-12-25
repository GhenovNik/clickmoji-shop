import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ACCEPT_COMMIT_PREFIX,
  ACCEPT_REPORT_PREFIX,
  ACCEPT_RUN_MARKER_FILE,
  ACCEPT_STAGING_PREFIX,
  VALID_ACCEPT_RUN_ID,
  cellRef,
  findBatchFiles,
  readBatchImages,
  type BatchFiles,
  type ManifestBatch,
} from '../../src/lib/services/emoji-batch-import';
import {
  assertOutputsSeparate,
  canonicalPath,
  isPathInside,
} from '../../src/lib/services/safe-paths';
import {
  MAX_ATTEMPTS,
  OcrUnavailableError,
  REASON_TEXT,
  checkPicture,
  decideBatch,
  flattenForOcr,
  hasReadableText,
  type BatchDecision,
  type CellReason,
  type CellRow,
  type OcrRecognizer,
} from './emoji-acceptance';

// One attempt of the batch generation (AGE-1465, #179): checks every cell of the selected batches in
// --dir, decides each batch as accepted, retry or manual, copies the accepted batches into --accept-dir
// and writes a machine-readable report plus a local HTML page for the rejected pictures.

export type AcceptanceOptions = {
  dir: string;
  manifest: ManifestBatch[];
  manifestPath?: string;
  // Batch IDs to check; all manifest batches when omitted.
  batchIds?: string[];
  attempt: number;
  // Folder of the confirmed sheets for the import preview. Copies only accepted batches; nothing is copied
  // when omitted, or when the OCR is unavailable.
  acceptDir?: string;
  reviewDir: string;
  reportPath: string;
  ocr: OcrRecognizer;
  ocrName: string;
};

export type FailureRow = { batch: string; cell: number; locale: 'ru' | 'en'; reason: CellReason };

export type BatchReport = {
  batch: string;
  kind: 'universal' | 'text';
  decision: BatchDecision;
  error?: string;
  rows: CellRow[];
};

export type AcceptanceReport = {
  attempt: number;
  dir: string;
  ocr: string;
  // 'ok' when the check ran; 'blocked-ocr-unavailable' when a universal picture could not be OCR-checked
  // and nothing was copied.
  status: 'ok' | 'blocked-ocr-unavailable';
  ocrError?: string;
  batches: BatchReport[];
  accepted: string[];
  retry: string[];
  manual: string[];
  failures: FailureRow[];
  copied: string[];
};

export function validateAttempt(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_ATTEMPTS) {
    throw new Error(
      `--attempt: нужен номер 1..${MAX_ATTEMPTS} (первая попытка и до двух повторов)`
    );
  }
  return attempt;
}

export function selectBatches(manifest: ManifestBatch[], batchIds?: string[]): ManifestBatch[] {
  if (!batchIds || batchIds.length === 0) return manifest;
  const unknown = batchIds.filter((id) => !manifest.some((batch) => batch.batch === id));
  if (unknown.length > 0) {
    throw new Error(`Нет в манифесте: ${unknown.join(', ')}`);
  }
  return manifest.filter((batch) => batchIds.includes(batch.batch));
}

type Picture = {
  batch: ManifestBatch;
  cell: ManifestBatch['cells'][number];
  locale: 'ru' | 'en';
  webp: Buffer;
  ref: string;
};

export async function runAcceptance(options: AcceptanceOptions): Promise<AcceptanceReport> {
  validateAttempt(options.attempt);
  const ids = new Set<string>();
  for (const batch of options.manifest) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(batch.batch)) {
      throw new Error(`Некорректный идентификатор пачки: ${batch.batch}`);
    }
    if (ids.has(batch.batch)) throw new Error(`Повтор пачки: ${batch.batch}`);
    ids.add(batch.batch);
    const cells = new Set<number>();
    for (const cell of batch.cells) {
      if (
        !Number.isInteger(cell.cell) ||
        cell.cell < 1 ||
        cell.cell > batch.cells.length ||
        cells.has(cell.cell)
      ) {
        throw new Error(`Неверный номер ячейки в ${batch.batch}`);
      }
      cells.add(cell.cell);
    }
  }
  const batches = selectBatches(options.manifest, options.batchIds);
  const selectedBatchIds = new Set(batches.map((batch) => batch.batch));
  const canonicalDir = canonicalPath(options.dir);
  const canonicalReviewDir = canonicalPath(options.reviewDir);
  if (canonicalReviewDir === canonicalDir) {
    throw new Error(`Папка просмотра совпадает со входной: ${options.reviewDir}`);
  }
  if (options.acceptDir) {
    assertOutputsSeparate({ inputDir: options.dir, outDir: options.acceptDir, outputNames: [] });
    if (canonicalReviewDir === canonicalPath(options.acceptDir)) {
      throw new Error(`Папка просмотра совпадает с --accept-dir: ${options.reviewDir}`);
    }
  }
  if (lstatSync(options.reviewDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Выходной путь — ссылка: ${options.reviewDir}`);
  }
  if (lstatSync(join(options.reviewDir, 'ocr'), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Выходной путь — ссылка: ${join(options.reviewDir, 'ocr')}`);
  }

  // Discover all batch source files (including nested `<dir>/<batch>/...`) in every mode so
  // review/report collision checks cover them even when --accept-dir is omitted.
  const discoveredByBatch = new Map<string, BatchFiles>();
  const batchSourceInputs: string[] = [];
  for (const batch of options.manifest) {
    let files: BatchFiles | undefined;
    if (selectedBatchIds.has(batch.batch)) {
      files = findBatchFiles(options.dir, batch.batch);
    } else {
      const batchEntry = lstatSync(join(options.dir, batch.batch), { throwIfNoEntry: false });
      if (!batchEntry || (!batchEntry.isSymbolicLink() && batchEntry.isDirectory())) {
        files = findBatchFiles(options.dir, batch.batch);
      }
    }
    if (!files) continue;
    discoveredByBatch.set(batch.batch, files);
    batchSourceInputs.push(...batchFilePaths(files));
  }

  const forbiddenOutputDirs: string[] = options.manifest.map((batch) =>
    canonicalPath(join(options.dir, batch.batch))
  );
  if (options.acceptDir) {
    for (const batch of options.manifest) {
      forbiddenOutputDirs.push(canonicalPath(join(options.acceptDir, batch.batch)));
    }
    if (existsSync(options.acceptDir)) {
      for (const name of readdirSync(options.acceptDir)) {
        if (
          name.startsWith(ACCEPT_STAGING_PREFIX) ||
          name.startsWith(ACCEPT_COMMIT_PREFIX) ||
          name.startsWith(ACCEPT_REPORT_PREFIX)
        ) {
          forbiddenOutputDirs.push(canonicalPath(join(options.acceptDir, name)));
        }
      }
    }
  }

  // Resolve the entire write set before creating any output, including OCR evidence.
  const reviewOutputs = [options.reportPath, join(options.reviewDir, 'index.html')];
  const acceptOutputs: string[] = [];
  let ocrCount = 0;
  for (const batch of batches) {
    for (const cell of batch.cells) {
      for (const locale of localesOf(batch)) {
        reviewOutputs.push(
          join(options.reviewDir, `${batch.batch}-${cell.cell}${locale === 'en' ? '-en' : ''}.webp`)
        );
      }
      if (batch.kind !== 'text') ocrCount++;
    }
    if (options.acceptDir) {
      acceptOutputs.push(join(options.acceptDir, batch.batch));
      const files = discoveredByBatch.get(batch.batch) ?? findBatchFiles(options.dir, batch.batch);
      for (const source of batchFilePaths(files)) {
        acceptOutputs.push(join(options.acceptDir, batch.batch, basename(source)));
      }
    }
  }
  for (let i = 1; i <= ocrCount; i++)
    reviewOutputs.push(join(options.reviewDir, 'ocr', `ocr-${String(i).padStart(4, '0')}.png`));

  for (const candidate of [options.reviewDir, ...reviewOutputs]) {
    const canonical = canonicalPath(candidate);
    if (forbiddenOutputDirs.some((dir) => isPathInside(dir, canonical))) {
      throw new Error(`Выходной путь не может находиться внутри каталога пачки: ${candidate}`);
    }
  }

  const inputs = [
    ...(existsSync(options.dir)
      ? readdirSync(options.dir).map((name) => join(options.dir, name))
      : []),
    ...batchSourceInputs,
  ];
  if (options.manifestPath) inputs.push(options.manifestPath);
  const paths = new Set(inputs.map(canonicalPath));
  const identities = new Set<string>();
  addFileIdentities(inputs, identities);

  assertNoOutputConflicts(acceptOutputs, paths, identities);

  // Also guard already-published files in --accept-dir against review/report collisions.
  const acceptExistingFiles: string[] = [];
  if (options.acceptDir && existsSync(options.acceptDir)) {
    for (const batch of options.manifest) {
      const acceptBatchDir = join(options.acceptDir, batch.batch);
      const stat = lstatSync(acceptBatchDir, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
        for (const name of readdirSync(acceptBatchDir)) {
          acceptExistingFiles.push(join(acceptBatchDir, name));
        }
      }
    }
  }
  const reviewPaths = new Set([...paths, ...acceptExistingFiles.map(canonicalPath)]);
  const reviewIdentities = new Set(identities);
  addFileIdentities(acceptExistingFiles, reviewIdentities);
  assertNoOutputConflicts(reviewOutputs, reviewPaths, reviewIdentities);

  const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const canonicalReportPath = canonicalPath(options.reportPath);
  const ocrDir = join(canonicalReviewDir, 'ocr');
  const outputDirs = [dirname(canonicalReportPath), canonicalReviewDir];
  if (ocrCount) outputDirs.push(ocrDir);
  const canonicalAcceptDir = options.acceptDir ? canonicalPath(options.acceptDir) : undefined;
  for (const output of [canonicalReportPath, ...outputDirs, canonicalAcceptDir]) {
    if (output?.split(sep).some(isAcceptanceInternalName)) {
      throw new Error(`Выходной путь зарезервирован приёмкой: ${output}`);
    }
  }
  const outputLocks = new Map<string, number>();

  try {
    // Creating the review tree also creates a shared report parent when both use a new directory.
    mkdirSync(ocrCount ? ocrDir : canonicalReviewDir, { recursive: true });
    for (const dir of [...new Set(outputDirs)].sort()) {
      outputLocks.set(dir, acquireDirectoryLock(dir));
    }

    const htmlPath = join(options.reviewDir, 'index.html');
    if (canonicalAcceptDir && existsSync(canonicalAcceptDir)) {
      const recoveryLock = outputLocks.has(canonicalAcceptDir)
        ? undefined
        : acquireDirectoryLock(canonicalAcceptDir);
      try {
        const recovered = await tryRecoverCommittedReport({
          options,
          batches,
          discoveredByBatch,
          htmlPath,
        });
        if (recovered) return recovered;
      } finally {
        releaseDirectoryLock(recoveryLock);
      }
    }

    const rowsByBatch = new Map<string, CellRow[]>();
    const errorByBatch = new Map<string, string>();
    const pictures: Picture[] = [];
    const snapshotsByBatch = new Map<string, Map<string, Buffer>>();

    // Pass 1: slice and normalise exactly as the import does, then check each picture's pixels.
    for (const batch of batches) {
      const files = discoveredByBatch.get(batch.batch) ?? findBatchFiles(options.dir, batch.batch);
      const snapshots = new Map<string, Buffer>();
      snapshotsByBatch.set(batch.batch, snapshots);
      const rows: CellRow[] = [];
      rowsByBatch.set(batch.batch, rows);
      let images;
      try {
        images = await readBatchImages(batch, files, (path) => {
          const bytes = readFileSync(path);
          snapshots.set(path, bytes);
          return bytes;
        });
      } catch (error) {
        errorByBatch.set(batch.batch, (error as Error).message);
        for (const cell of batch.cells) {
          for (const locale of localesOf(batch)) {
            rows.push(rowFor(batch, cell, locale, ['normalize-error']));
          }
        }
        continue;
      }
      for (const cell of batch.cells) {
        const picture = images.get(cell.cell);
        for (const locale of localesOf(batch)) {
          const source = locale === 'ru' ? picture?.ru : picture?.en;
          if (!source) {
            rows.push(rowFor(batch, cell, locale, ['missing']));
            continue;
          }
          const check = await checkPicture(source);
          const row = rowFor(batch, cell, locale, check.reasons, {
            bytes: check.bytes,
            edgeMaxAlpha: check.edgeMaxAlpha,
            whiteFillShare: check.whiteFillShare,
          });
          rows.push(row);
          const name = `${batch.batch}-${cell.cell}${locale === 'en' ? '-en' : ''}.webp`;
          writeFileAtomic(join(options.reviewDir, name), source);
          if (batch.kind !== 'text' && locale === 'ru') {
            pictures.push({
              batch,
              cell,
              locale,
              webp: source,
              ref: cellRef(batch.batch, cell.cell),
            });
          }
        }
      }
    }

    // Pass 2: OCR of the visible area of every universal picture. Any failure rejects the picture.
    const report: AcceptanceReport = {
      attempt: options.attempt,
      dir: options.dir,
      ocr: options.ocrName,
      status: 'ok',
      batches: [],
      accepted: [],
      retry: [],
      manual: [],
      failures: [],
      copied: [],
    };
    if (pictures.length > 0) {
      const items = await Promise.all(
        pictures.map(async (picture) => ({
          ref: picture.ref,
          png: await flattenForOcr(picture.webp),
        }))
      );
      try {
        const texts = await options.ocr(items);
        for (const picture of pictures) {
          const found = texts.get(picture.ref);
          if (!found) throw new Error(`OCR не вернул ответ для ${picture.ref}`);
          const row = findRow(rowsByBatch.get(picture.batch.batch) ?? [], picture.cell.cell, 'ru');
          row.ocrTexts = found;
          if (hasReadableText(found)) addReason(row, 'ocr-text');
        }
      } catch (error) {
        if (error instanceof OcrUnavailableError) {
          report.status = 'blocked-ocr-unavailable';
          report.ocrError = error.message;
          for (const picture of pictures) {
            addReason(
              findRow(rowsByBatch.get(picture.batch.batch) ?? [], picture.cell.cell, 'ru'),
              'ocr-unavailable'
            );
          }
        } else {
          report.ocrError = (error as Error).message;
          for (const picture of pictures) {
            addReason(
              findRow(rowsByBatch.get(picture.batch.batch) ?? [], picture.cell.cell, 'ru'),
              'ocr-error'
            );
          }
        }
      }
    }

    // Decisions: a batch is accepted only when all its rows pass; the attempt number sets retry or manual.
    for (const batch of batches) {
      const rows = rowsByBatch.get(batch.batch) ?? [];
      const decision = decideBatch(rows, options.attempt);
      report.batches.push({
        batch: batch.batch,
        kind: batch.kind ?? 'universal',
        decision,
        error: errorByBatch.get(batch.batch),
        rows,
      });
      if (decision === 'accepted') report.accepted.push(batch.batch);
      if (decision === 'retry') report.retry.push(batch.batch);
      if (decision === 'manual') report.manual.push(batch.batch);
      for (const row of rows) {
        for (const reason of row.reasons) {
          report.failures.push({ batch: batch.batch, cell: row.cell, locale: row.locale, reason });
        }
      }
    }

    // Publish each accepted batch as an isolated staging directory inside --accept-dir with a
    // per-run `.accept-run` marker, persist the immutable pre-commit report payload, atomically commit
    // `.accept-commit-<runId>` as an irreversible boundary (never rolled back once observable to
    // import), and only then publish HTML & JSON reports.
    if (
      options.acceptDir &&
      canonicalAcceptDir &&
      report.status === 'ok' &&
      report.accepted.length > 0
    ) {
      const acceptDir = options.acceptDir;
      const batchesToPublish: {
        id: string;
        files: { destName: string; bytes: Buffer; destPath: string }[];
        stageDir?: string;
        targetDir: string;
      }[] = [];
      for (const id of report.accepted) {
        const files: { destName: string; bytes: Buffer; destPath: string }[] = [];
        const seenNames = new Set<string>();
        const targetDir = join(acceptDir, id);
        for (const [path, bytes] of snapshotsByBatch.get(id) ?? []) {
          const destName = basename(path);
          if (seenNames.has(destName)) {
            throw new Error(`Конфликт имени файла при публикации: ${destName}`);
          }
          seenNames.add(destName);
          files.push({ destName, bytes, destPath: join(targetDir, destName) });
        }
        if (files.length === 0) {
          throw new Error(`Нет файлов для публикации принятой пачки: ${id}`);
        }
        batchesToPublish.push({ id, files, targetDir });
      }

      const plannedCopied = batchesToPublish.flatMap((b) => b.files.map((f) => f.destPath));
      report.copied = plannedCopied;
      const htmlContent = reviewHtml(report);
      const reportContent = JSON.stringify(report, null, 2) + '\n';
      const priorHtml = readFileState(htmlPath);
      const priorReport = readFileState(options.reportPath);
      // Stage report & HTML temp files (and HTML backup) before touching --accept-dir.
      const stagedReports = stageReports(htmlPath, htmlContent, options.reportPath, reportContent);
      const { fingerprint: inputFingerprint } = readAcceptanceInputs({
        options,
        batches,
        discoveredByBatch,
        existingSnapshots: snapshotsByBatch,
      });

      const commitMarkerPath = join(acceptDir, `${ACCEPT_COMMIT_PREFIX}${runId}`);
      const pendingReportPath = join(acceptDir, `${ACCEPT_REPORT_PREFIX}${runId}.json`);
      const ownStagingDirs: string[] = [];
      const publishedBatchDirs: string[] = [];
      let publicationLock: number | undefined;
      let commitMarkerTmp: string | undefined;
      let pendingReportTmp: string | undefined;
      let committed = false;
      let reportsCommitted = false;
      try {
        mkdirSync(acceptDir, { recursive: true });
        if (!outputLocks.has(canonicalAcceptDir)) {
          publicationLock = acquireDirectoryLock(canonicalAcceptDir);
        }
        for (const id of report.accepted) {
          prepareBatchTargetOrRecoverOrphan(acceptDir, id);
        }

        commitMarkerTmp = writeAtomicTemp(commitMarkerPath, `${runId}\n`, 0o600);
        for (const batchPlan of batchesToPublish) {
          const stageDir = mkdtempSync(join(acceptDir, `${ACCEPT_STAGING_PREFIX}${batchPlan.id}-`));
          ownStagingDirs.push(stageDir);
          batchPlan.stageDir = stageDir;
          writeFileSync(join(stageDir, ACCEPT_RUN_MARKER_FILE), `${runId}\n`, { flag: 'wx' });
          for (const { destName, bytes } of batchPlan.files) {
            writeFileSync(join(stageDir, destName), bytes, { flag: 'wx' });
          }
          for (const { destName } of batchPlan.files) {
            const stat = lstatSync(join(stageDir, destName), { throwIfNoEntry: false });
            if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
              throw new Error(`Не подтверждён файл в staging при публикации: ${destName}`);
            }
          }
        }

        for (const batchPlan of batchesToPublish) {
          if (lstatSync(batchPlan.targetDir, { throwIfNoEntry: false })) {
            throw new Error(
              `${batchPlan.id} уже есть в --accept-dir: одна пачка берётся из одной попытки, сначала уберите старую`
            );
          }
          try {
            renameSync(batchPlan.stageDir!, batchPlan.targetDir);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST' || code === 'ENOTEMPTY') {
              throw new Error(
                `${batchPlan.id} уже есть в --accept-dir: одна пачка берётся из одной попытки, сначала уберите старую`,
                { cause: error }
              );
            }
            throw error;
          }
          publishedBatchDirs.push(batchPlan.targetDir);
          const idx = ownStagingDirs.indexOf(batchPlan.stageDir!);
          if (idx >= 0) ownStagingDirs.splice(idx, 1);
        }

        const confirmedCopied: string[] = [];
        for (const batchPlan of batchesToPublish) {
          const dirStat = lstatSync(batchPlan.targetDir, { throwIfNoEntry: false });
          if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new Error(
              `Не подтверждён каталог пачки после публикации: ${batchPlan.targetDir}`
            );
          }
          for (const { destPath } of batchPlan.files) {
            const stat = lstatSync(destPath, { throwIfNoEntry: false });
            if (stat && !stat.isSymbolicLink() && stat.isFile()) {
              confirmedCopied.push(destPath);
            }
          }
        }
        if (confirmedCopied.length !== plannedCopied.length) {
          throw new Error('Не все принятые файлы подтверждены после публикации');
        }
        report.copied = confirmedCopied;

        const pendingRecord: PendingCommittedReport = {
          version: 1,
          runId,
          inputFingerprint,
          canonicalAcceptDir,
          canonicalReviewDir,
          canonicalReportPath,
          canonicalHtmlPath: canonicalPath(htmlPath),
          priorHtml,
          priorReport,
          report,
        };
        pendingReportTmp = writeAtomicTemp(
          pendingReportPath,
          JSON.stringify(pendingRecord) + '\n',
          0o600
        );
        commitAtomicTemp(pendingReportTmp, pendingReportPath);
        pendingReportTmp = undefined;

        const pendingCommitMarkerTmp = commitMarkerTmp;
        commitMarkerTmp = undefined;
        try {
          commitAtomicTemp(pendingCommitMarkerTmp, commitMarkerPath);
          committed = true;
        } catch (markerError) {
          cleanupTempFile(pendingCommitMarkerTmp);
          throw markerError;
        }

        commitStagedReports(stagedReports);
        reportsCommitted = true;
      } catch (error) {
        if (!committed && !isCommitMarkerPresent(acceptDir, runId)) {
          report.copied = [];
          for (const dir of publishedBatchDirs) {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch {
              /* best-effort rollback of this run's uncommitted batch directories */
            }
          }
        }
        throw error;
      } finally {
        const isCommitted = committed || isCommitMarkerPresent(acceptDir, runId);
        cleanupTempFile(commitMarkerTmp);
        cleanupTempFile(pendingReportTmp);
        if (!isCommitted) {
          cleanupTempFile(pendingReportPath);
        }
        cleanupStagedReports(stagedReports);
        for (const stageDir of ownStagingDirs) {
          try {
            rmSync(stageDir, { recursive: true, force: true });
          } catch {
            /* ignore cleanup error */
          }
        }
        if (isCommitted && reportsCommitted) {
          // Run and its external reports are committed; remove recovery state and per-batch
          // `.accept-run` markers best-effort (`.accept-commit-<runId>` remains as the commit marker).
          cleanupTempFile(pendingReportPath);
          for (const batchPlan of batchesToPublish) {
            cleanupTempFile(join(batchPlan.targetDir, ACCEPT_RUN_MARKER_FILE));
          }
        }
        releaseDirectoryLock(publicationLock);
      }

      return report;
    }

    const stagedReports = stageReports(
      htmlPath,
      reviewHtml(report),
      options.reportPath,
      JSON.stringify(report, null, 2) + '\n'
    );
    commitStagedReports(stagedReports);
    return report;
  } finally {
    for (const fd of outputLocks.values()) releaseDirectoryLock(fd);
  }
}

function batchFilePaths(files: BatchFiles): string[] {
  return [
    ...(files.sheet ? [files.sheet] : []),
    ...(files.sheetEn ? [files.sheetEn] : []),
    ...Array.from(files.cells.values()).flatMap((cell) => [
      ...(cell.ru ? [cell.ru] : []),
      ...(cell.en ? [cell.en] : []),
    ]),
  ];
}

function addFileIdentities(filePaths: string[], identities: Set<string>): void {
  for (const filePath of filePaths) {
    try {
      const stat = statSync(filePath);
      if (stat.isFile()) identities.add(`${stat.dev}:${stat.ino}`);
    } catch {
      /* absent file */
    }
  }
}

function assertNoOutputConflicts(
  outputs: string[],
  paths: Set<string>,
  identities: Set<string>
): void {
  for (const output of outputs) {
    const canonical = canonicalPath(output);
    if (paths.has(canonical)) throw new Error(`Конфликт выходного пути: ${output}`);
    paths.add(canonical);
    const entry = lstatSync(output, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error(`Выходной путь — ссылка: ${output}`);
    if (entry?.isFile()) {
      const identity = `${entry.dev}:${entry.ino}`;
      if (identities.has(identity)) throw new Error(`Конфликт файлов: ${output}`);
      identities.add(identity);
    }
  }
}

function localesOf(batch: ManifestBatch): ('ru' | 'en')[] {
  return batch.kind === 'text' ? ['ru', 'en'] : ['ru'];
}

function rowFor(
  batch: ManifestBatch,
  cell: ManifestBatch['cells'][number],
  locale: 'ru' | 'en',
  reasons: CellReason[],
  extra: Partial<CellRow> = {}
): CellRow {
  return {
    batch: batch.batch,
    kind: batch.kind ?? 'universal',
    cell: cell.cell,
    name: cell.name,
    locale,
    ok: reasons.length === 0,
    reasons: [...reasons],
    ...extra,
  };
}

function findRow(rows: CellRow[], cell: number, locale: 'ru' | 'en'): CellRow {
  const row = rows.find((candidate) => candidate.cell === cell && candidate.locale === locale);
  if (!row) throw new Error(`нет строки проверки ${cell} ${locale}`);
  return row;
}

function addReason(row: CellRow, reason: CellReason) {
  row.ok = false;
  if (!row.reasons.includes(reason)) row.reasons.push(reason);
}

const LEGACY_RUN_LOCK_PREFIX = '.accept-run-lock-';

function isAcceptanceInternalName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    (lower.startsWith('.') && lower.endsWith('.lock')) ||
    lower.startsWith('.accept-') ||
    lower.startsWith('..accept-')
  );
}

// The child flocks an inherited descriptor for the same open file description. Node keeps
// that descriptor open until the critical section ends, so exit or SIGKILL releases the lock.
const LOCK_DIRECTORY = `
use Fcntl qw(:flock);
use Errno qw(EAGAIN EWOULDBLOCK);
open(my $fh, '<&=3') or die "open inherited descriptor: $!";
exit 0 if flock($fh, LOCK_EX | LOCK_NB);
exit 75 if $! == EAGAIN || $! == EWOULDBLOCK;
die "flock: $!";
`;

function acquireDirectoryLock(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const result = spawnSync('/usr/bin/perl', ['-e', LOCK_DIRECTORY], {
      stdio: ['ignore', 'ignore', 'pipe', fd],
      encoding: 'utf8',
    });
    if (result.status === 75) {
      throw new Error(`Каталог ${path} уже используется другим запуском приёмки`);
    }
    if (result.error || result.status !== 0) {
      throw new Error(
        `Не удалось заблокировать каталог ${path}: ${result.error?.message ?? result.stderr}`
      );
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function releaseDirectoryLock(fd: number | undefined): void {
  if (fd !== undefined) closeSync(fd);
}

// Retain the liveness check for uncommitted transactions written by the old CLI.
function hasLiveLegacyOwner(acceptDir: string, runId: string): boolean {
  const lockPath = join(acceptDir, `${LEGACY_RUN_LOCK_PREFIX}${runId}`);
  const stat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Некорректный файл блокировки: ${lockPath}`);
  }
  try {
    const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (owner?.runId !== runId || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readValidRunMarker(batchDir: string): string | undefined {
  const markerPath = join(batchDir, ACCEPT_RUN_MARKER_FILE);
  const stat = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  try {
    const runId = readFileSync(markerPath, 'utf8').trim();
    return VALID_ACCEPT_RUN_ID.test(runId) ? runId : undefined;
  } catch {
    return undefined;
  }
}

function isCommitMarkerPresent(acceptDir: string, runId: string): boolean {
  const commitStat = lstatSync(join(acceptDir, `${ACCEPT_COMMIT_PREFIX}${runId}`), {
    throwIfNoEntry: false,
  });
  return Boolean(commitStat && !commitStat.isSymbolicLink() && commitStat.isFile());
}

// The accept-directory lock serializes publishers and orphan cleanup for this entire directory.
function cleanupDeadUncommittedRun(acceptDir: string, deadRunId: string): void {
  for (const entry of readdirSync(acceptDir, { withFileTypes: true })) {
    const entryPath = join(acceptDir, entry.name);
    if (
      entry.isFile() &&
      (entry.name.startsWith(`.${ACCEPT_COMMIT_PREFIX}${deadRunId}.tmp-`) ||
        entry.name.startsWith(`.${ACCEPT_REPORT_PREFIX}${deadRunId}.json.tmp-`) ||
        entry.name === `${ACCEPT_REPORT_PREFIX}${deadRunId}.json`)
    ) {
      cleanupTempFile(entryPath);
    }
    if (
      entry.isDirectory() &&
      (!entry.name.startsWith('.') || entry.name.startsWith(ACCEPT_STAGING_PREFIX)) &&
      readValidRunMarker(entryPath) === deadRunId
    ) {
      rmSync(entryPath, { recursive: true, force: true });
    }
  }
  cleanupTempFile(join(acceptDir, `${LEGACY_RUN_LOCK_PREFIX}${deadRunId}`));
}

function prepareBatchTargetOrRecoverOrphan(acceptDir: string, batch: string): void {
  const alreadyError = () =>
    new Error(
      `${batch} уже есть в --accept-dir: одна пачка берётся из одной попытки, сначала уберите старую`
    );

  const batchDir = join(acceptDir, batch);
  const entry = lstatSync(batchDir, { throwIfNoEntry: false });
  if (entry) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw alreadyError();
    }
    const orphanRunId = readValidRunMarker(batchDir);
    if (!orphanRunId || isCommitMarkerPresent(acceptDir, orphanRunId)) {
      throw alreadyError();
    }
    if (hasLiveLegacyOwner(acceptDir, orphanRunId)) {
      throw new Error(`Публикация пачки ${batch} уже выполняется другим процессом`);
    }
    cleanupDeadUncommittedRun(acceptDir, orphanRunId);
  }

  const files = findBatchFiles(acceptDir, batch);
  if (files.sheet || files.sheetEn || files.cells.size > 0) {
    throw alreadyError();
  }
}

type FileState = {
  existed: boolean;
  sha256?: string;
};

type PendingCommittedReport = {
  version: 1;
  runId: string;
  inputFingerprint: string;
  canonicalAcceptDir: string;
  canonicalReviewDir: string;
  canonicalReportPath: string;
  canonicalHtmlPath: string;
  priorHtml: FileState;
  priorReport: FileState;
  report: AcceptanceReport;
};

type FileBackup = {
  existed: boolean;
  backupTmp?: string;
};

type StagedReports = {
  htmlPath: string;
  htmlTmp?: string;
  htmlSha256: string;
  htmlBackup: FileBackup;
  reportPath: string;
  reportTmp?: string;
};

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function readFileState(targetPath: string): FileState {
  assertRegularOrMissingTarget(targetPath);
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing && existing.isFile()) {
    return { existed: true, sha256: sha256Hex(readFileSync(targetPath)) };
  }
  return { existed: false };
}

function matchesFileState(current: FileState, expected: FileState): boolean {
  if (current.existed !== expected.existed) return false;
  return !current.existed || current.sha256 === expected.sha256;
}

function isFileStateShape(value: unknown): value is FileState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<FileState>;
  if (typeof candidate.existed !== 'boolean') return false;
  return candidate.existed
    ? typeof candidate.sha256 === 'string' && /^[a-f0-9]{64}$/.test(candidate.sha256)
    : candidate.sha256 === undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseRecoveryRow(
  value: unknown,
  batch: ManifestBatch,
  cell: ManifestBatch['cells'][number],
  locale: CellRow['locale']
): CellRow | undefined {
  const row = asRecord(value);
  const kind = batch.kind ?? 'universal';
  if (
    !row ||
    row.batch !== batch.batch ||
    row.kind !== kind ||
    row.cell !== cell.cell ||
    row.name !== cell.name ||
    row.locale !== locale ||
    !Array.isArray(row.reasons) ||
    !row.reasons.every(
      (reason): reason is CellReason =>
        typeof reason === 'string' && Object.hasOwn(REASON_TEXT, reason)
    ) ||
    new Set(row.reasons).size !== row.reasons.length ||
    row.ok !== (row.reasons.length === 0)
  ) {
    return undefined;
  }
  const result = rowFor(batch, cell, locale, row.reasons);
  const { bytes, edgeMaxAlpha, whiteFillShare, ocrTexts } = row;
  if (bytes !== undefined) {
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return undefined;
    result.bytes = bytes;
  }
  if (edgeMaxAlpha !== undefined) {
    if (
      typeof edgeMaxAlpha !== 'number' ||
      !Number.isInteger(edgeMaxAlpha) ||
      edgeMaxAlpha < 0 ||
      edgeMaxAlpha > 255
    )
      return undefined;
    result.edgeMaxAlpha = edgeMaxAlpha;
  }
  if (whiteFillShare !== undefined) {
    if (
      typeof whiteFillShare !== 'number' ||
      whiteFillShare < 0 ||
      whiteFillShare > 1 ||
      !Number.isFinite(whiteFillShare)
    )
      return undefined;
    result.whiteFillShare = whiteFillShare;
  }
  if (ocrTexts !== undefined) {
    if (
      kind !== 'universal' ||
      !Array.isArray(ocrTexts) ||
      !ocrTexts.every((text) => typeof text === 'string')
    )
      return undefined;
    result.ocrTexts = ocrTexts;
  }
  return result;
}

// Mirror the order in which readBatchImages reads the sheets and single-cell overrides.
// Every accepted row has a picture, so both text locales and all selected overrides were read.
function acceptedSources(batch: ManifestBatch, files: BatchFiles): string[] {
  const sources = new Set<string>();
  const add = (path: string | undefined) => {
    if (path) sources.add(path);
  };
  add(files.sheet);
  if (batch.kind === 'text') add(files.sheetEn);
  for (const cell of batch.cells) {
    const single = files.cells.get(cell.cell);
    add(single?.ru);
    if (batch.kind === 'text') add(single?.en);
  }
  return [...sources];
}

type RecoveryFile = { batch: string; source: string; destination: string };

function parseRecoveryReport(
  value: unknown,
  options: AcceptanceOptions,
  acceptDir: string,
  batches: ManifestBatch[],
  discoveredByBatch: Map<string, BatchFiles>
): { report: AcceptanceReport; files: RecoveryFile[] } | undefined {
  const raw = asRecord(value);
  if (
    !raw ||
    raw.attempt !== options.attempt ||
    raw.dir !== options.dir ||
    raw.ocr !== options.ocrName ||
    raw.status !== 'ok' ||
    (raw.ocrError !== undefined && typeof raw.ocrError !== 'string') ||
    !Array.isArray(raw.batches) ||
    raw.batches.length !== batches.length
  ) {
    return undefined;
  }
  const report: AcceptanceReport = {
    attempt: options.attempt,
    dir: options.dir,
    ocr: options.ocrName,
    status: 'ok',
    batches: [],
    accepted: [],
    retry: [],
    manual: [],
    failures: [],
    copied: [],
  };
  if (raw.ocrError !== undefined) report.ocrError = raw.ocrError;
  const files: RecoveryFile[] = [];
  for (const [index, batch] of batches.entries()) {
    const entry = asRecord(raw.batches[index]);
    const kind = batch.kind ?? 'universal';
    if (
      !entry ||
      entry.batch !== batch.batch ||
      entry.kind !== kind ||
      (entry.error !== undefined && typeof entry.error !== 'string') ||
      !Array.isArray(entry.rows)
    )
      return undefined;

    const rows: CellRow[] = [];
    for (const cell of batch.cells) {
      for (const locale of localesOf(batch)) {
        const row = parseRecoveryRow(entry.rows[rows.length], batch, cell, locale);
        if (!row) return undefined;
        rows.push(row);
        for (const reason of row.reasons) {
          report.failures.push({ batch: batch.batch, cell: cell.cell, locale, reason });
        }
      }
    }
    if (entry.rows.length !== rows.length) return undefined;
    const decision = decideBatch(rows, options.attempt);
    if (entry.decision !== decision) return undefined;
    report.batches.push({ batch: batch.batch, kind, decision, error: entry.error, rows });
    report[decision].push(batch.batch);
    if (decision !== 'accepted') continue;
    const discovered = discoveredByBatch.get(batch.batch);
    if (!discovered) return undefined;
    const sources = acceptedSources(batch, discovered);
    if (
      sources.length === 0 ||
      new Set(sources.map((source) => basename(source))).size !== sources.length
    ) {
      return undefined;
    }
    for (const source of sources) {
      files.push({
        batch: batch.batch,
        source,
        destination: join(acceptDir, batch.batch, basename(source)),
      });
    }
  }
  report.copied = files.map(({ destination }) => destination);
  const derivedKeys = ['accepted', 'retry', 'manual', 'failures', 'copied'] as const;
  if (
    !report.accepted.length ||
    derivedKeys.some((key) => !isDeepStrictEqual(raw[key], report[key]))
  ) {
    return undefined;
  }
  return { report, files };
}

function readAcceptanceInputs(params: {
  options: AcceptanceOptions;
  batches: ManifestBatch[];
  discoveredByBatch: Map<string, BatchFiles>;
  existingSnapshots?: Map<string, Map<string, Buffer>>;
}): { fingerprint: string; digests: Map<string, string> } {
  const { options, batches, discoveredByBatch, existingSnapshots } = params;
  const digests = new Map<string, string>();
  const sourceEntries = batches.map((batch) => {
    const files = discoveredByBatch.get(batch.batch);
    const snapshotMap = existingSnapshots?.get(batch.batch);
    const fileDigests = files
      ? [...batchFilePaths(files)].sort().map((filePath) => {
          let bytes = snapshotMap?.get(filePath);
          if (!bytes) {
            try {
              bytes = readFileSync(filePath);
            } catch {
              return { name: basename(filePath), sha256: null };
            }
          }
          const sha256 = sha256Hex(bytes);
          digests.set(filePath, sha256);
          return { name: basename(filePath), sha256 };
        })
      : [];
    return {
      batch: batch.batch,
      kind: batch.kind ?? 'universal',
      cells: batch.cells,
      files: fileDigests,
    };
  });
  const fingerprint = sha256Hex(
    JSON.stringify({
      attempt: options.attempt,
      dir: canonicalPath(options.dir),
      acceptDir: options.acceptDir ? canonicalPath(options.acceptDir) : null,
      reviewDir: canonicalPath(options.reviewDir),
      reportPath: canonicalPath(options.reportPath),
      ocrName: options.ocrName,
      batches: sourceEntries,
    })
  );
  return { fingerprint, digests };
}

// Returns true when targetPath is safe to overwrite (matches pre-commit state), false when it
// already holds the exact target payload, and throws if a foreign writer changed it meanwhile.
function assertCanSafelyRestoreTarget(
  targetPath: string,
  priorState: FileState,
  targetContent: string,
  label: string
): boolean {
  const current = readFileState(targetPath);
  const targetSha = sha256Hex(targetContent);
  if (current.existed && current.sha256 === targetSha) {
    return false;
  }
  if (matchesFileState(current, priorState)) {
    return true;
  }
  throw new Error(
    `${label} (${targetPath}) уже изменён другим запуском после фиксации пачек; восстановление отменено, чтобы не перезаписать чужой отчёт`
  );
}

// Verifies existing review WebPs byte-for-byte against the expected normalized output and publishes
// missing ones atomically from a temp file without overwriting foreign or damaged files.
async function ensureReviewWebps(params: {
  options: AcceptanceOptions;
  batches: ManifestBatch[];
  discoveredByBatch: Map<string, BatchFiles>;
  report: AcceptanceReport;
  digests: Map<string, string>;
}): Promise<void> {
  const { options, batches, discoveredByBatch, report, digests } = params;
  const batchMap = new Map(batches.map((b) => [b.batch, b]));
  for (const batchReport of report.batches) {
    const expectedRows = batchReport.rows.filter(
      (row) => !row.reasons.includes('missing') && !row.reasons.includes('normalize-error')
    );
    if (expectedRows.length === 0) continue;
    const batch = batchMap.get(batchReport.batch);
    const files = batch ? discoveredByBatch.get(batch.batch) : undefined;
    if (!batch || !files) {
      throw new Error(
        `Не найдены исходные файлы пачки ${batchReport.batch} для проверки предпросмотра`
      );
    }
    const images = await readBatchImages(batch, files, (path) => {
      const bytes = readFileSync(path);
      if (sha256Hex(bytes) !== digests.get(path)) {
        throw new Error(`Входной файл изменён во время восстановления: ${path}`);
      }
      return bytes;
    });
    for (const row of expectedRows) {
      const pic = images.get(row.cell);
      const source = row.locale === 'ru' ? pic?.ru : pic?.en;
      if (!source) {
        throw new Error(
          `Не удалось восстановить предпросмотр для ${batch.batch} #${row.cell} (${row.locale})`
        );
      }
      const name = `${batch.batch}-${row.cell}${row.locale === 'en' ? '-en' : ''}.webp`;
      const targetPath = join(options.reviewDir, name);
      const existingBytes = readRegularFileIfPresent(targetPath);
      if (existingBytes !== undefined) {
        if (existingBytes.equals(source)) continue;
        throw new Error(
          `Файл предпросмотра (${targetPath}) не совпадает с ожидаемым изображением; восстановление отменено, чтобы не перезаписать чужой или повреждённый файл`
        );
      }
      const tmpPath = writeAtomicTemp(targetPath, source);
      try {
        linkSync(tmpPath, targetPath);
      } finally {
        cleanupTempFile(tmpPath);
      }
    }
  }
}

function verifyCommittedBatchesIntact(
  acceptDir: string,
  runId: string,
  accepted: string[],
  files: RecoveryFile[],
  digests: Map<string, string>
): void {
  const canonicalAcceptDir = canonicalPath(acceptDir);
  for (const batchId of accepted) {
    const batchDir = join(canonicalAcceptDir, batchId);
    const dirStat = lstatSync(batchDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Зафиксированный каталог пачки отсутствует или повреждён: ${batchDir}`);
    }
    const markerStat = lstatSync(join(batchDir, ACCEPT_RUN_MARKER_FILE), { throwIfNoEntry: false });
    if (markerStat && readValidRunMarker(batchDir) !== runId) {
      throw new Error(`Каталог пачки ${batchId} принадлежит другому запуску`);
    }
  }
  for (const { batch, source, destination } of files) {
    const filePath = join(canonicalAcceptDir, batch, basename(destination));
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (
      !stat ||
      !stat.isFile() ||
      canonicalPath(filePath) !== filePath ||
      sha256Hex(readFileSync(filePath)) !== digests.get(source)
    ) {
      throw new Error(`Файл зафиксированной пачки отсутствует или изменён: ${filePath}`);
    }
  }
}

async function tryRecoverCommittedReport(params: {
  options: AcceptanceOptions;
  batches: ManifestBatch[];
  discoveredByBatch: Map<string, BatchFiles>;
  htmlPath: string;
}): Promise<AcceptanceReport | undefined> {
  const { options, batches, discoveredByBatch, htmlPath } = params;
  const acceptDir = options.acceptDir;
  if (!acceptDir) return undefined;

  const canonicalAcceptDir = canonicalPath(acceptDir);
  const canonicalReviewDir = canonicalPath(options.reviewDir);
  const canonicalReportPath = canonicalPath(options.reportPath);
  const canonicalHtmlPath = join(canonicalReviewDir, 'index.html');
  let inputs: ReturnType<typeof readAcceptanceInputs> | undefined;

  for (const entry of readdirSync(acceptDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.startsWith(ACCEPT_REPORT_PREFIX) ||
      !entry.name.endsWith('.json')
    ) {
      continue;
    }
    const runId = entry.name.slice(ACCEPT_REPORT_PREFIX.length, -'.json'.length);
    if (!VALID_ACCEPT_RUN_ID.test(runId) || !isCommitMarkerPresent(acceptDir, runId)) continue;
    const pendingPath = join(canonicalAcceptDir, entry.name);
    let record: Record<string, unknown> | undefined;
    try {
      const fd = openSync(
        pendingPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        if (!fstatSync(fd).isFile()) continue;
        record = asRecord(JSON.parse(readFileSync(fd, 'utf8')));
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    if (!record || typeof record.inputFingerprint !== 'string') continue;
    inputs ??= readAcceptanceInputs({ options, batches, discoveredByBatch });
    if (record.inputFingerprint !== inputs.fingerprint) continue;

    const invalidRecord = () => new Error(`Некорректная запись восстановления: ${pendingPath}`);
    if (
      record.version !== 1 ||
      record.runId !== runId ||
      record.canonicalAcceptDir !== canonicalAcceptDir ||
      record.canonicalReviewDir !== canonicalReviewDir ||
      record.canonicalReportPath !== canonicalReportPath ||
      record.canonicalHtmlPath !== canonicalHtmlPath ||
      !isFileStateShape(record.priorHtml) ||
      !isFileStateShape(record.priorReport)
    ) {
      throw invalidRecord();
    }
    const recovery = parseRecoveryReport(
      record.report,
      options,
      acceptDir,
      batches,
      discoveredByBatch
    );
    if (!recovery) throw invalidRecord();
    if (hasLiveLegacyOwner(acceptDir, runId)) continue;

    const { report, files } = recovery;
    verifyCommittedBatchesIntact(acceptDir, runId, report.accepted, files, inputs.digests);
    const htmlContent = reviewHtml(report);
    const reportContent = JSON.stringify(report, null, 2) + '\n';
    const { priorHtml, priorReport } = record;
    const checkTargets = () => ({
      writeHtml: assertCanSafelyRestoreTarget(htmlPath, priorHtml, htmlContent, 'HTML-отчёт'),
      writeReport: assertCanSafelyRestoreTarget(
        options.reportPath,
        priorReport,
        reportContent,
        'JSON-отчёт'
      ),
    });
    checkTargets();

    await ensureReviewWebps({
      options,
      batches,
      discoveredByBatch,
      report,
      digests: inputs.digests,
    });

    verifyCommittedBatchesIntact(acceptDir, runId, report.accepted, files, inputs.digests);
    const targets = checkTargets();
    if (targets.writeHtml || targets.writeReport) {
      commitStagedReports(
        stageReports(htmlPath, htmlContent, options.reportPath, reportContent, targets)
      );
    }
    cleanupTempFile(pendingPath);
    for (const batchId of report.accepted) {
      cleanupTempFile(join(acceptDir, batchId, ACCEPT_RUN_MARKER_FILE));
    }
    cleanupTempFile(join(acceptDir, `${LEGACY_RUN_LOCK_PREFIX}${runId}`));
    return report;
  }
  return undefined;
}

function fileIdentity(targetPath: string): string | undefined {
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  return `${stat.dev}:${stat.ino}`;
}

// True only when the file is proven to be the one this run wrote. Linux may give a freed inode to the
// file that replaces it, and a write in place keeps the inode, so the content must match as well.
// A file that cannot be read is not proven ours: the rollback leaves it alone.
function isOwnFile(targetPath: string, identity: string | undefined, sha256: string): boolean {
  if (!identity) return false;
  try {
    const content = readRegularFileIfPresent(targetPath);
    return (
      content !== undefined &&
      sha256Hex(content) === sha256 &&
      fileIdentity(targetPath) === identity
    );
  } catch {
    return false;
  }
}

function assertRegularOrMissingTarget(targetPath: string): void {
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error(`Выходной путь — ссылка: ${targetPath}`);
  }
  if (existing && !existing.isFile()) {
    throw new Error(`Выходной путь не является файлом: ${targetPath}`);
  }
}

function resolveReportMode(targetPath: string): number {
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink() && existing.isFile()) {
    return existing.mode & 0o777;
  }
  return 0o600;
}

function prepareFileBackup(targetPath: string): FileBackup {
  assertRegularOrMissingTarget(targetPath);
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing && existing.isFile()) {
    const bytes = readFileSync(targetPath);
    const mode = existing.mode & 0o777;
    return { existed: true, backupTmp: writeAtomicTemp(targetPath, bytes, mode) };
  }
  return { existed: false };
}

function restoreFileOrUnlink(targetPath: string, backup: FileBackup): void {
  if (backup.existed && backup.backupTmp) {
    renameSync(backup.backupTmp, targetPath);
    backup.backupTmp = undefined;
  } else if (!backup.existed) {
    cleanupTempFile(targetPath);
  }
}

function stageReports(
  htmlPath: string,
  htmlContent: string,
  reportPath: string,
  reportContent: string,
  targets: { writeHtml?: boolean; writeReport?: boolean } = {}
): StagedReports {
  const { writeHtml = true, writeReport = true } = targets;
  const staged: StagedReports = {
    htmlPath,
    htmlSha256: sha256Hex(htmlContent),
    htmlBackup: { existed: false },
    reportPath,
  };
  try {
    assertRegularOrMissingTarget(reportPath);
    assertRegularOrMissingTarget(htmlPath);
    if (writeHtml) {
      staged.htmlBackup = prepareFileBackup(htmlPath);
      staged.htmlTmp = writeAtomicTemp(htmlPath, htmlContent, resolveReportMode(htmlPath));
    }
    if (writeReport) {
      staged.reportTmp = writeAtomicTemp(reportPath, reportContent, resolveReportMode(reportPath));
    }
    return staged;
  } catch (error) {
    cleanupStagedReports(staged);
    throw error;
  }
}

function commitStagedReports(staged: StagedReports): void {
  let htmlCommittedId: string | undefined;
  try {
    if (staged.htmlTmp) {
      commitAtomicTemp(staged.htmlTmp, staged.htmlPath);
      staged.htmlTmp = undefined;
      htmlCommittedId = fileIdentity(staged.htmlPath);
    }
    if (staged.reportTmp) {
      commitAtomicTemp(staged.reportTmp, staged.reportPath);
      staged.reportTmp = undefined;
    }
  } catch (error) {
    if (isOwnFile(staged.htmlPath, htmlCommittedId, staged.htmlSha256)) {
      try {
        restoreFileOrUnlink(staged.htmlPath, staged.htmlBackup);
      } catch {
        /* best-effort restore */
      }
    }
    throw error;
  } finally {
    cleanupStagedReports(staged);
  }
}

function cleanupStagedReports(staged: StagedReports): void {
  cleanupTempFile(staged.htmlTmp);
  staged.htmlTmp = undefined;
  cleanupTempFile(staged.reportTmp);
  staged.reportTmp = undefined;
  cleanupTempFile(staged.htmlBackup.backupTmp);
  staged.htmlBackup.backupTmp = undefined;
}

function writeAtomicTemp(targetPath: string, content: string | Buffer, mode = 0o600): string {
  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
    if (mode !== 0o600) {
      fchmodSync(fd, mode);
    }
    writeFileSync(fd, content);
    closeSync(fd);
    fd = undefined;
    return tmpPath;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close error */
      }
    }
    if (created) {
      cleanupTempFile(tmpPath);
    }
    throw error;
  }
}

function readRegularFileIfPresent(targetPath: string): Buffer | undefined {
  assertRegularOrMissingTarget(targetPath);
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!existing) return undefined;
  const fd = openSync(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Выходной путь не является файлом: ${targetPath}`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeFileAtomic(
  targetPath: string,
  content: string | Buffer,
  mode = resolveReportMode(targetPath)
): void {
  assertRegularOrMissingTarget(targetPath);
  const tmpPath = writeAtomicTemp(targetPath, content, mode);
  try {
    commitAtomicTemp(tmpPath, targetPath);
  } catch (error) {
    cleanupTempFile(tmpPath);
    throw error;
  }
}

function commitAtomicTemp(tmpPath: string, targetPath: string): void {
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error(`Выходной путь — ссылка: ${targetPath}`);
  }
  renameSync(tmpPath, targetPath);
}

function cleanupTempFile(path: string | undefined): void {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    /* ignore cleanup error */
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Local review page: the pictures of the attempt with their reasons. Relative links to the webp files
// in the same folder; nothing is uploaded.
export function reviewHtml(report: AcceptanceReport): string {
  const DECISION: Record<BatchDecision, string> = {
    accepted: 'принято',
    retry: 'повтор',
    manual: 'ручной список',
  };
  const sections = report.batches
    .map((batch) => {
      const cells = batch.rows
        .map((row) => {
          const suffix = row.locale === 'en' ? '-en' : '';
          const picture =
            row.reasons.includes('missing') || row.reasons.includes('normalize-error')
              ? ''
              : `<img src="${escapeHtml(`${batch.batch}-${row.cell}${suffix}.webp`)}" width="128" height="128" alt="">`;
          const reasons = row.reasons.length
            ? row.reasons.map((reason) => escapeHtml(REASON_TEXT[reason])).join('; ')
            : 'ok';
          return `<tr class="${row.ok ? 'ok' : 'bad'}"><td>${escapeHtml(String(row.cell))}</td><td>${row.locale}</td><td>${escapeHtml(row.name)}</td><td>${picture}</td><td>${row.bytes ?? ''}</td><td>${reasons}</td></tr>`;
        })
        .join('\n');
      const error = batch.error ? `<p class="bad">${escapeHtml(batch.error)}</p>` : '';
      return `<section><h2>${escapeHtml(batch.batch)} — ${DECISION[batch.decision]}</h2>${error}<table><thead><tr><th>#</th><th>locale</th><th>name</th><th>picture</th><th>bytes</th><th>reasons</th></tr></thead><tbody>${cells}</tbody></table></section>`;
    })
    .join('\n');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Приёмка попытки ${report.attempt}</title>
<style>body{font-family:system-ui,sans-serif;margin:16px;background:#fff;color:#111}table{border-collapse:collapse;margin-bottom:24px}td,th{border:1px solid #ccc;padding:4px 8px;vertical-align:middle}tr.bad{background:#fde7e7}.bad{color:#a40000}img{background:repeating-conic-gradient(#ddd 0 25%,#fff 0 50%) 0 0/16px 16px}@media (prefers-color-scheme: dark){body{background:#111;color:#eee}tr.bad{background:#3a1717}td,th{border-color:#444}}</style></head><body>
<h1>Приёмка попытки ${report.attempt}</h1>
<p>OCR: ${escapeHtml(report.ocr)}; статус: ${escapeHtml(report.status)}; принято ${report.accepted.length}, повтор ${report.retry.length}, ручной список ${report.manual.length}.</p>
${report.ocrError ? `<p class="bad">${escapeHtml(report.ocrError)}</p>` : ''}
${sections}
</body></html>
`;
}
