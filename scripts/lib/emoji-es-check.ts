import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { sliceSheet } from '../../src/lib/services/emoji-batch-import';
import {
  EmptyEmojiImageError,
  normalizeEmojiImage,
} from '../../src/lib/services/emoji-image-normalize';
import type { EsSheet } from '../emoji-es-labels';
import { checkPicture, flattenForOcr } from './emoji-acceptance';
import { visionOcrRecognizer, type PictureLayout } from './emoji-acceptance-ocr';

export const sha = (image: Buffer) => createHash('sha256').update(image).digest('hex');
// Pilot minimum 0.9704. The highest of 3,796 wrong within-sheet pairs was 0.9008;
// 0.91 keeps even the two similar spice jars apart (see GENERATION.md).
const threshold = 0.91;
const side = 64;

// Same physical positions and gap policy as readBatchImages(kind: 'text'). Keep holes for QC.
export async function crops(path: string) {
  const cells = await sliceSheet(readFileSync(path), 9);
  return Promise.all(
    cells.map(async (cell) => {
      try {
        return await normalizeEmojiImage(cell, { clearEnclosedGaps: false });
      } catch (error) {
        if (error instanceof EmptyEmojiImageError) return null;
        throw error;
      }
    })
  );
}

// Ignore the union of both Vision label regions, including a one-sample halo. Weight by
// foreground, not canvas: two different thin bottles don't match just because both have margins.
function similarity(a: Buffer, b: Buffer, boxes: number[][]) {
  let difference = 0;
  let weight = 0;
  for (let i = 0; i < a.length; i += 4) {
    const alpha = a[i + 3];
    const beta = b[i + 3];
    if (!alpha && !beta) continue;
    const x = (i / 4) % side;
    const y = Math.floor(i / 4 / side);
    if (
      boxes.some(
        ([l, t, r, b]) =>
          x >= l * side - 1.5 && x <= r * side + 0.5 && y >= t * side - 1.5 && y <= b * side + 0.5
      )
    )
      continue;
    weight += Math.max(alpha, beta);
    difference += Math.abs(alpha - beta);
    for (let c = i; c < i + 3; c++) {
      difference += (Math.abs(a[c] - b[c]) * Math.min(alpha, beta)) / (3 * 255);
    }
  }
  return weight ? Number((1 - difference / weight).toFixed(4)) : 0;
}

export function labelStatus(label: string, lines: string[]) {
  const clean = (s: string) =>
    s.normalize('NFC').toLocaleLowerCase('es').trim().replace(/\s+/gu, ' ');
  const expected = clean(label);
  const actual = clean(lines.join(' '));
  if (expected === actual) return 'ok';
  const unaccent = (s: string) => s.normalize('NFD').replace(/\u0301/g, '');
  return unaccent(expected) === unaccent(actual) ? 'accent' : 'review';
}

export type Checked = {
  key: string;
  label: string;
  status: 'ok' | 'review' | 'accent' | 'missing';
  sha256?: string;
  reasons?: string[];
  texts?: string[];
  similarity?: number;
  nearestOther?: number;
  faces?: number;
};

type Pair = { row: Checked; en: Buffer; es: Buffer | null };

async function comparisons(dir: string, pairs: Pair[]) {
  mkdirSync(dir);
  for (let i = 0; i < pairs.length; i += 9) {
    const layers: { input: Buffer; top: number; left: number }[] = [];
    for (const [j, { row, en, es }] of pairs.slice(i, i + 9).entries()) {
      const left = (j % 3) * 528;
      const top = Math.floor(j / 3) * 296;
      const title = `${row.key}   EN / ES   ${row.label}`
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;');
      const color = row.status === 'ok' ? '#234' : '#a20';
      const svg = `<svg width="528" height="40" xmlns="http://www.w3.org/2000/svg"><text x="12" y="26" fill="${color}" font-size="17">${title}</text></svg>`;
      layers.push({ input: Buffer.from(svg), top, left }, { input: en, left, top: top + 40 });
      if (es) layers.push({ input: es, left: left + 256, top: top + 40 });
    }
    await sharp({ create: { width: 1584, height: 888, channels: 3, background: 'white' } })
      .composite(layers)
      .png()
      .toFile(join(dir, `${String(i / 9 + 1).padStart(3, '0')}.png`));
  }
}

async function inspect(pairs: Pair[], language: 'en' | 'es') {
  const pictures = new Map<string, PictureLayout>();
  const items = [];
  const pixels = new Map<string, Buffer>();
  for (const pair of pairs) {
    const image = pair[language];
    if (!image) continue;
    const ref = pair.row.key;
    pixels.set(ref, await sharp(image).resize(side).ensureAlpha().raw().toBuffer());
    const png = await sharp(await flattenForOcr(image))
      .resize(768)
      .png()
      .toBuffer();
    items.push({ ref, png });
  }
  const workDir = mkdtempSync(join(tmpdir(), `es-layout-${language}-`));
  try {
    const recognize = visionOcrRecognizer({ workDir, layout: { language, pictures } });
    return { texts: await recognize(items), pictures, pixels };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function check(dir: string, sheets: EsSheet[]) {
  const out = join(dir, 'check');
  if (existsSync(out) && !lstatSync(out).isDirectory()) throw new Error('Invalid check directory');
  mkdirSync(out, { recursive: true });
  const run = mkdtempSync(join(out, 'run-'));
  const pairs: Pair[] = [];
  const cells: Checked[] = [];
  const blanks: Record<string, boolean> = {};
  const missing: string[] = [];
  for (const { batch, folder, cells: labels } of sheets) {
    const path = join(dir, `${batch}-es.jpg`);
    const es = existsSync(path) ? await crops(path) : null;
    const en = es && (await crops(join(folder, 'import-sheets', `${batch}-en.jpg`)));
    if (!es) missing.push(batch);
    for (let i = 0; i < 9; i++) {
      const key = `${batch}:${i + 1}`;
      const item = labels.find(({ cell }) => cell === i + 1);
      if (!item) {
        if (es) blanks[key] = !es[i];
        continue;
      }
      const row: Checked = { key, label: item.label, status: es ? 'review' : 'missing' };
      cells.push(row);
      if (!es) continue;
      const original = en?.[i];
      if (!original) throw new Error(`Empty EN reference: ${key}`);
      pairs.push({ row, en: original, es: es[i] });
    }
  }
  const spanish = await inspect(pairs, 'es');
  const english = await inspect(pairs, 'en');
  for (const { row, es } of pairs) {
    if (!es) {
      row.reasons = ['empty'];
      continue;
    }
    const { key, label } = row;
    row.sha256 = sha(es);
    row.texts = spanish.texts.get(key)!;
    const layout = spanish.pictures.get(key)!;
    row.faces = layout.faces;
    const compare = (ref: string) =>
      similarity(english.pixels.get(ref)!, spanish.pixels.get(key)!, [
        ...layout.boxes,
        ...english.pictures.get(ref)!.boxes,
      ]);
    row.similarity = compare(key);
    const others = pairs.filter(
      ({ row }) => row.key !== key && row.key.split(':')[0] === key.split(':')[0]
    );
    row.nearestOther = Math.max(0, ...others.map(({ row }) => compare(row.key)));
    row.reasons = [...(await checkPicture(es)).reasons];
    if (row.faces) row.reasons.push('face');
    if (row.similarity < threshold || row.similarity <= row.nearestOther)
      row.reasons.push('object');
    const text = labelStatus(label, row.texts);
    row.status = row.reasons.length ? 'review' : text;
    if (text !== 'ok') row.reasons.push(text === 'accent' ? 'accent' : 'label');
  }
  const keys = (status: Checked['status']) =>
    cells.filter((row) => row.status === status).map((row) => row.key);
  const summary = {
    ok: keys('ok').length,
    accent: keys('accent').length,
    review: keys('review').length,
    missing: keys('missing').length,
    missingSheets: missing,
    unexpected: Object.keys(blanks).filter((k) => !blanks[k]),
    accents: keys('accent'),
    disputes: keys('review'),
    run,
  };
  await comparisons(join(run, 'all'), pairs);
  await comparisons(
    join(run, 'review'),
    pairs.filter(({ row }) => row.status === 'review')
  );
  await comparisons(
    join(run, 'accent'),
    pairs.filter(({ row }) => row.status === 'accent')
  );
  const temp = join(run, 'report.tmp');
  writeFileSync(temp, JSON.stringify({ summary, threshold, blanks, cells }, null, 2) + '\n');
  renameSync(temp, join(out, 'report.json'));
  return summary;
}
