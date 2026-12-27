// @vitest-environment node
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizeEmojiImage } from '../../src/lib/services/emoji-image-normalize';
import { sliceSheet } from '../../src/lib/services/emoji-batch-import';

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
const publisher = '../emoji-es-publish';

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

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('AC-6 accepts case, NFC and line breaks, but not missing accents, ñ or extra words', async () => {
  const { labelStatus } = await import(publisher);
  expect(labelStatus(label, ['PIÑA', 'Y CAFÉ'])).toBe('ok');
  expect(labelStatus(label, ['Piña y cafe'])).toBe('accent');
  expect(labelStatus(label, ['Pina y café'])).toBe('review');
  expect(labelStatus(label, [label, 'XL'])).toBe('review');
  expect(labelStatus(label, [])).toBe('review');
});

async function publish(status = 'ok', execute = true, hash = sha256) {
  const { publish } = await import(publisher);
  return publish(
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
