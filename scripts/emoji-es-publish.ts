import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { CURRENT_PICTURE_HOST, isUploadthingPictureUrl } from '../src/lib/http-url';
import { cellRef } from '../src/lib/services/emoji-batch-import';
import { ImageLocaleConflict, importImageLocaleCell } from '../src/lib/services/image-locale-cells';
import { esDirectory, esSheets, type EsSheet } from './emoji-es-labels';
import { openDatabase, runDatabaseScript } from './lib/database-script';
import { check, crops, sha, type Checked } from './lib/emoji-es-check';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const reviews = z.record(
  z.string(),
  z.object({ sha256: hash, decision: z.enum(['accept', 'reject']) })
);
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const save = (path: string, data: unknown) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
const valid = (url: string) =>
  typeof url === 'string' &&
  url.startsWith(`https://${CURRENT_PICTURE_HOST}/f/`) &&
  isUploadthingPictureUrl(url);

type Uploaded = { key: string; imageUrl: string };
function localeCell({ key, imageUrl }: Uploaded) {
  const match = /^(text-\d{3}):([1-9])$/.exec(key);
  if (!match || key === 'text-710:1' || !valid(imageUrl)) throw new Error('Invalid ES cell');
  const groupKey = cellRef(match[1], Number(match[2]));
  return { groupKey, sourceRef: `${groupKey}:es`, locale: 'es', imageUrl };
}

// No uploader means read-only. Both write modes use this same verification of the actual JPEG,
// the latest review (including vetoes), and the journal. Never infer a URL from the filename.
export async function publish(
  dir: string,
  sheets: EsSheet[],
  rows: Checked[],
  upload?: (image: Buffer, key: string) => Promise<string>
) {
  const checked = new Map(rows.map((row) => [row.key, row]));
  const reviewPath = join(dir, 'reviewed.json');
  const reviewed = reviews.parse(existsSync(reviewPath) ? read(reviewPath) : {});
  const keys = sheets.flatMap(({ batch, cells }) => cells.map(({ cell }) => `${batch}:${cell}`));
  if (
    checked.size !== rows.length ||
    checked.size !== keys.length ||
    keys.some((k) => !checked.has(k)) ||
    Object.keys(reviewed).some((k) => !checked.has(k))
  ) {
    throw new Error('Check report or reviewed.json does not match the manifest');
  }
  const journal = join(dir, 'uploads');
  if (existsSync(journal) && !lstatSync(journal).isDirectory())
    throw new Error('Invalid journal directory');
  const result = {
    planned: 0,
    uploaded: 0,
    reused: 0,
    skipped: 0,
    cells: [] as Uploaded[],
    errors: [] as string[],
  };
  for (const { batch, cells } of sheets) {
    const path = join(dir, `${batch}-es.jpg`);
    const images = existsSync(path) ? await crops(path) : null;
    if (images?.some((image, i) => image && !cells.some((c) => c.cell === i + 1))) {
      result.errors.push(`${batch}: expected blank position is occupied`);
      continue;
    }
    for (const { cell, label } of cells) {
      const key = `${batch}:${cell}`;
      const row = checked.get(key)!;
      const review = reviewed[key];
      const image = images?.[cell - 1];
      const folder = join(journal, `${batch}-${cell}`);
      const receipt = join(folder, 'cell.json');
      if (existsSync(folder) && (!lstatSync(folder).isDirectory() || !existsSync(receipt))) {
        result.errors.push(`${key}: uncertain upload; reconcile manually`);
        continue;
      }
      if (row.status === 'missing' && !image && !review) {
        result.skipped++;
        continue;
      }
      if (
        !image ||
        row.label !== label ||
        row.sha256 !== sha(image) ||
        (review && review.sha256 !== row.sha256)
      ) {
        result.errors.push(`${key}: missing or stale crop, label or review`);
        continue;
      }
      if (review ? review.decision !== 'accept' : row.status !== 'ok') {
        result.skipped++;
        continue;
      }
      const sha256 = row.sha256;
      if (existsSync(receipt)) {
        try {
          const saved = read(receipt);
          const entry = { key, imageUrl: saved.imageUrl };
          const expected = localeCell(entry);
          if (
            saved.sha256 !== sha256 ||
            saved.sourceRef !== expected.sourceRef ||
            saved.groupKey !== expected.groupKey ||
            saved.locale !== 'es'
          )
            throw new Error();
          result.cells.push(entry);
          result.reused++;
        } catch {
          result.errors.push(`${key}: invalid upload receipt; reconcile manually`);
        }
        continue;
      }
      result.planned++;
      if (!upload) continue;
      mkdirSync(journal, { recursive: true, mode: 0o700 });
      try {
        // Exclusive claim before the network call. A crash or ambiguous response leaves a
        // directory without a valid cell.json: never replay, including concurrent invocations.
        mkdirSync(folder, { mode: 0o700 });
        save(join(folder, 'intent.json'), { key, sha256 });
        const entry = { key, imageUrl: await upload(image, key) };
        save(receipt, { ...localeCell(entry), sha256 });
        result.cells.push(entry);
        result.uploaded++;
      } catch {
        result.errors.push(`${key}: uncertain upload; reconcile manually`);
      }
    }
  }
  return result;
}

export async function writeCells(
  db: Parameters<typeof importImageLocaleCell>[0],
  cells: Uploaded[],
  pauseMs = 1000
) {
  let changed = 0;
  const errors: string[] = [];
  for (const [i, entry] of cells.entries()) {
    if (i) await pause(pauseMs);
    try {
      const result = await importImageLocaleCell(db, localeCell(entry), { addOnly: true });
      if (result.libraryChanged || result.changed.product || result.changed.variant) changed++;
    } catch (error) {
      if (!(error instanceof ImageLocaleConflict)) throw error;
      errors.push(`${entry.key}: ${error.message}`);
    }
  }
  return { changed, errors, exitCode: errors.length ? 1 : 0 };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      execute: { type: 'boolean' },
      'pause-ms': { type: 'string' },
    },
  });
  const [step] = positionals;
  const delay = Number(values['pause-ms'] ?? 1000);
  if (
    positionals.length !== 1 ||
    !['check', 'upload', 'write'].includes(step) ||
    (step === 'check' && values.execute) ||
    (step !== 'write' && values['pause-ms'] !== undefined) ||
    !Number.isSafeInteger(delay) ||
    delay < 0 ||
    delay > 2147483647
  ) {
    throw new Error(
      'Usage: emoji-es-publish.ts check|upload|write [--dir batches-root] [--execute] [--pause-ms 1000]'
    );
  }
  const root = resolve(values.dir ?? join(homedir(), 'Projects/clickmoji-batches'));
  const dir = esDirectory(root);
  const sheets = esSheets(root, 'read');
  if (step === 'check') {
    const summary = await check(dir, sheets);
    console.log(JSON.stringify(summary, null, 2));
    if (summary.unexpected.length) process.exitCode = 1;
    return;
  }
  const { cells: rows } = read(join(dir, 'check', 'report.json'));
  if (step === 'upload' && values.execute && !process.env.UPLOADTHING_TOKEN?.trim()) {
    throw new Error('Missing UploadThing configuration; no upload attempted');
  }
  const upload =
    step === 'upload' && values.execute
      ? async (imageBuffer: Buffer, productName: string) => {
          const { uploadNormalizedEmojiImage } = await import('../src/lib/services/emoji-upload');
          return (await uploadNormalizedEmojiImage({ imageBuffer, productName })).imageUrl;
        }
      : undefined;
  const { cells, errors, planned, ...counts } = await publish(dir, sheets, rows, upload);
  console.log(
    JSON.stringify({
      step,
      execute: !!values.execute,
      ...counts,
      plannedUploads: planned,
      readyToWrite: cells.length,
    })
  );
  if (step === 'write' && values.execute && planned)
    errors.push(`No upload receipt yet for ${planned} approved cells`);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  if (step === 'write' && values.execute && cells.length) {
    const result = await writeCells(await openDatabase(), cells, delay);
    for (const error of result.errors) console.error(error);
    console.log(JSON.stringify({ changed: result.changed, conflicts: result.errors.length }));
    if (result.exitCode) process.exitCode = result.exitCode;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runDatabaseScript('ES publication failed', main);
}
