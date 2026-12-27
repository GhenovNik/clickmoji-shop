// @vitest-environment node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizeEmojiImage } from '../../src/lib/services/emoji-image-normalize';
import { sliceSheet } from '../../src/lib/services/emoji-batch-import';
import { publish as processCells } from '../emoji-es-publish';
import { check, labelStatus, type Checked } from './emoji-es-check';
import * as vision from './emoji-acceptance-ocr';

// Every publish() slices and encodes a real sheet; CI runners need more than the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

const url = 'https://3kv5vvupx6.ufs.sh/f/test-es.webp';
const key = 'text-710:2';
const label = 'Piña y café';
const sheet = {
  batch: 'text-710',
  folder: '',
  source: '',
  cells: [{ cell: 2, label, en: 'Pineapple', es: 'Piña', ru: 'Ананас' }],
};
let dir: string;
let image: Buffer;
let sha256: string;
const upload = vi.fn(async () => url);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'publish-es-'));
  upload.mockClear();
  image = await sharp({ create: { width: 300, height: 300, channels: 3, background: 'white' } })
    .composite([
      {
        input: { create: { width: 40, height: 80, channels: 3, background: 'red' } },
        left: 130,
        top: 10,
      },
    ])
    .jpeg()
    .toBuffer();
  writeFileSync(join(dir, 'text-710-es.jpg'), image);
  const crop = await normalizeEmojiImage((await sliceSheet(image, 9))[1]);
  sha256 = createHash('sha256').update(crop).digest('hex');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('AC-6 accepts case, NFC and line breaks, but not missing accents, ñ or extra words', () => {
  expect(labelStatus(label, ['PIÑA', 'Y CAFÉ'])).toBe('ok');
  expect(labelStatus(label, ['Piña y cafe'])).toBe('accent');
  expect(labelStatus(label, ['Pina y café'])).toBe('review');
  expect(labelStatus(label, [label, 'XL'])).toBe('review');
  expect(labelStatus(label, [])).toBe('review');
});

it('AC-6/7: sparse sheet keeps the hole, flags a face and a changed object, lists absent sheets', async () => {
  const en = join(dir, 'import-sheets');
  mkdirSync(en);
  writeFileSync(join(en, 'text-710-en.jpg'), await sharp(image).negate().png().toBuffer());
  vi.spyOn(vision, 'visionOcrRecognizer').mockImplementation(({ layout }) => async (items) => {
    expect(items.map((item) => item.ref)).toEqual([key]);
    layout!.pictures.set(key, { boxes: [], faces: layout!.language === 'es' ? 1 : 0 });
    return new Map([[key, [label]]]);
  });
  const summary = await check(dir, [
    { ...sheet, folder: dir },
    { ...sheet, batch: 'text-707' },
  ]);
  expect(summary).toMatchObject({
    review: 1,
    missing: 1,
    missingSheets: ['text-707'],
    disputes: [key],
  });
  const report = JSON.parse(readFileSync(join(dir, 'check/report.json'), 'utf8'));
  expect(report.blanks['text-710:1']).toBe(true);
  expect(report.cells[0]).toMatchObject({ key, sha256, reasons: ['face', 'object'] });
  expect(existsSync(join(summary.run, 'review/001.png'))).toBe(true);
});

async function publish(status: Checked['status'] = 'ok', execute = true, hash = sha256) {
  return processCells(
    dir,
    [sheet],
    [{ key, label, status, sha256: hash }],
    execute ? upload : undefined
  );
}

it('AC-8 plans without side effects, sends the checked WebP once and resumes', async () => {
  expect(await publish('ok', false)).toMatchObject({ planned: 1 });
  expect(existsSync(join(dir, 'uploads'))).toBe(false);
  expect(upload).not.toHaveBeenCalled();
  expect(await publish()).toMatchObject({ uploaded: 1 });
  expect(await publish()).toMatchObject({ uploaded: 0, reused: 1 });
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledWith(
    await normalizeEmojiImage((await sliceSheet(image, 9))[1]),
    key
  );
});

it('AC-8 binds review and report to the current crop; a rejection overrides OCR', async () => {
  const review = (decision: string, hash = sha256) =>
    writeFileSync(
      join(dir, 'reviewed.json'),
      JSON.stringify({ [key]: { sha256: hash, decision } })
    );
  await publish('accent');
  review('reject');
  await publish();
  review('accept', '0'.repeat(64));
  expect((await publish('review')).errors).toContainEqual(expect.stringContaining(key));
  review('accept');
  expect((await publish('ok', true, '0'.repeat(64))).errors).toContainEqual(
    expect.stringContaining(key)
  );
  expect(upload).not.toHaveBeenCalled();
  await publish('accent');
  expect(upload).toHaveBeenCalledTimes(1);
});

it('AC-8: a crash before receipt or an occupied blank never causes a fresh upload', async () => {
  const folder = join(dir, 'uploads/text-710-2');
  mkdirSync(folder, { recursive: true });
  expect((await publish()).errors).toContainEqual(expect.stringContaining('uncertain'));
  rmSync(folder, { recursive: true });
  writeFileSync(join(dir, 'text-710-es.jpg'), await sharp(image).negate().png().toBuffer());
  expect((await publish()).errors).toContainEqual(expect.stringContaining('blank'));
  expect(upload).not.toHaveBeenCalled();
});

it('INV-2 checks a reused receipt before write, not just the original upload response', async () => {
  await publish();
  const path = join(dir, 'uploads/text-710-2/cell.json');
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  expect(receipt).toEqual({
    sourceRef: 'text-710#2:es',
    groupKey: 'text-710#2',
    locale: 'es',
    imageUrl: url,
    sha256,
  });
  writeFileSync(path, JSON.stringify({ ...receipt, imageUrl: 'https://utfs.io/f/old.webp' }));
  expect(await publish()).toMatchObject({ cells: [], errors: [expect.stringContaining(key)] });
  expect(upload).toHaveBeenCalledTimes(1);
});

it.each(['timeout', 'https://utfs.io/f/old.webp', 'https://3kv5vvupx6.ufs.sh.evil.invalid/f/x'])(
  'INV-2 / AC-8 never retries an uncertain upload: %s',
  async (result) => {
    if (result === 'timeout') upload.mockRejectedValueOnce(new Error('timeout'));
    else upload.mockResolvedValueOnce(result);
    for (let attempt = 0; attempt < 2; attempt++) {
      const report = await publish();
      expect(report.errors).toContainEqual(expect.stringContaining(key));
      expect(report.cells).toEqual([]);
    }
    expect(upload).toHaveBeenCalledTimes(1);
  }
);
