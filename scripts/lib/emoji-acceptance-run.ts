import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  cellRef,
  findBatchFiles,
  readBatchImages,
  type ManifestBatch,
} from '../../src/lib/services/emoji-batch-import';
import { assertOutputsSeparate } from '../../src/lib/services/safe-paths';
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
  if (options.acceptDir) {
    assertOutputsSeparate({ inputDir: options.dir, outDir: options.acceptDir, outputNames: [] });
  }
  mkdirSync(options.reviewDir, { recursive: true });

  const rowsByBatch = new Map<string, CellRow[]>();
  const errorByBatch = new Map<string, string>();
  const pictures: Picture[] = [];
  const snapshotsByBatch = new Map<string, Map<string, Buffer>>();

  // Pass 1: slice and normalise exactly as the import does, then check each picture's pixels.
  for (const batch of batches) {
    const files = findBatchFiles(options.dir, batch.batch);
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
        writeFileSync(join(options.reviewDir, name), source);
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

  // Copy only when the check ran completely and the accept folder holds nothing for these batches yet:
  // a RU and an EN sheet of one batch must come from one attempt, never from two.
  if (options.acceptDir && report.status === 'ok' && report.accepted.length > 0) {
    for (const id of report.accepted) {
      if (hasAnyFile(options.acceptDir, id)) {
        throw new Error(
          `${id} уже есть в --accept-dir: одна пачка берётся из одной попытки, сначала уберите старую`
        );
      }
    }
    mkdirSync(options.acceptDir, { recursive: true });
    for (const id of report.accepted) {
      const snapshots = snapshotsByBatch.get(id);
      if (!snapshots) continue;
      for (const [path, bytes] of snapshots) {
        const target = join(options.acceptDir, basename(path));
        writeFileSync(target, bytes, { flag: 'wx' });
        report.copied.push(target);
      }
    }
  }

  writeFileSync(options.reportPath, JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(options.reviewDir, 'index.html'), reviewHtml(report));
  return report;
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

function hasAnyFile(folder: string, batch: string): boolean {
  if (!existsSync(folder)) return false;
  const files = findBatchFiles(folder, batch);
  return Boolean(files.sheet || files.sheetEn || files.cells.size > 0);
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
