// @vitest-environment node
import { SIZE, canvas, colouredObject, inCircle, toWebp } from './emoji-acceptance-helpers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  ACCEPTANCE_LIMITS,
  OcrUnavailableError,
  checkPicture,
  decideBatch,
  flattenForOcr,
  hasReadableText,
  type CellRow,
} from './emoji-acceptance';
import { visionOcrRecognizer } from './emoji-acceptance-ocr';

describe('checkPicture: пиксели нормализованной картинки', () => {
  it('прозрачный край и цветной объект проходят', async () => {
    const webp = await toWebp(await colouredObject());
    const check = await checkPicture(webp);
    expect(check.reasons).toEqual([]);
    expect(check.format).toBe('webp');
    expect(check.width).toBe(SIZE);
    expect(check.height).toBe(SIZE);
    expect(check.bytes).toBeLessThanOrEqual(ACCEPTANCE_LIMITS.maxBytes);
    expect(check.edgeMaxAlpha).toBeLessThanOrEqual(ACCEPTANCE_LIMITS.edgeAlphaMax);
  });

  it('непрозрачный край отбраковывается', async () => {
    const webp = await toWebp(
      await canvas(SIZE, SIZE, (x, y) =>
        inCircle(x, y, 128, 128, 90) ? [200, 40, 30, 255] : [10, 10, 200, 255]
      )
    );
    const check = await checkPicture(webp);
    expect(check.reasons).toContain('edge-not-transparent');
  });

  it('внутренняя белая прямоугольная подложка отбраковывается', async () => {
    // Opaque white square covering 216 of 256 pixels, transparent margin of 20 px: the edge is clear,
    // the backing spans the square and is entirely white.
    const webp = await toWebp(
      await canvas(SIZE, SIZE, (x, y) =>
        x >= 20 && x < 236 && y >= 20 && y < 236 ? [255, 255, 255, 255] : [0, 0, 0, 0]
      )
    );
    const check = await checkPicture(webp);
    expect(check.reasons).toEqual(['white-backing']);
    expect(check.whiteFillShare).toBeGreaterThanOrEqual(ACCEPTANCE_LIMITS.backingFillShare);
  });

  it('круглый белый объект не отбраковывается как подложка', async () => {
    // Circle of radius 100 on a transparent field: its bounding box is about 78% white.
    const webp = await toWebp(
      await canvas(SIZE, SIZE, (x, y) =>
        inCircle(x, y, 128, 128, 100) ? [255, 255, 255, 255] : [0, 0, 0, 0]
      )
    );
    const check = await checkPicture(webp);
    expect(check.reasons).toEqual([]);
    expect(check.whiteFillShare).toBeLessThan(ACCEPTANCE_LIMITS.backingFillShare);
  });

  it('пустая картинка, не декодируемые данные, не WebP и не 256×256', async () => {
    const empty = await toWebp(await canvas(SIZE, SIZE, () => [0, 0, 0, 0]));
    expect((await checkPicture(empty)).reasons).toEqual(['empty']);

    expect((await checkPicture(Buffer.from('не картинка'))).reasons).toEqual(['not-decodable']);

    const png = await colouredObject();
    expect((await checkPicture(png)).reasons).toContain('not-webp');

    const small = await sharp(await colouredObject())
      .resize(200, 200)
      .webp()
      .toBuffer();
    expect((await checkPicture(small)).reasons).toContain('wrong-size');
  });

  it('WebP больше 30 000 байт отбраковывается', async () => {
    // Pseudo-random noise with alpha does not compress below the limit.
    let seed = 7;
    const noise = await canvas(SIZE, SIZE, () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return [seed & 255, (seed >> 8) & 255, (seed >> 16) & 255, 255];
    });
    const webp = await sharp(noise).webp({ quality: 95 }).toBuffer();
    const check = await checkPicture(webp);
    expect(webp.byteLength).toBeGreaterThan(ACCEPTANCE_LIMITS.maxBytes);
    expect(check.reasons).toContain('too-large');
  });
});

describe('hasReadableText и decideBatch', () => {
  it('буквы и цифры — текст, знаки и пробелы — нет', () => {
    expect(hasReadableText(['Кефир'])).toBe(true);
    expect(hasReadableText(['50%'])).toBe(true);
    expect(hasReadableText(['  ', '👍', '—'])).toBe(false);
    expect(hasReadableText([])).toBe(false);
  });

  const row = (ok: boolean): CellRow => ({
    batch: 'batch-901',
    kind: 'universal',
    cell: 1,
    name: 'Тест',
    locale: 'ru',
    ok,
    reasons: ok ? [] : ['edge-not-transparent'],
  });

  it('пачка принимается только когда все ячейки проходят', () => {
    expect(decideBatch([row(true), row(true)], 1)).toBe('accepted');
    expect(decideBatch([row(true), row(false)], 1)).toBe('retry');
    expect(decideBatch([row(true), row(false)], 2)).toBe('retry');
    expect(decideBatch([row(false)], 3)).toBe('manual');
    expect(decideBatch([], 1)).toBe('retry');
  });
});

describe('OCR adapter', () => {
  it('не на macOS — OcrUnavailableError, без запуска', async () => {
    const recognize = visionOcrRecognizer({
      workDir: join(tmpdir(), 'unused-ocr'),
      platform: 'linux',
    });
    await expect(recognize([{ ref: 'batch-901#1', png: Buffer.from('x') }])).rejects.toBeInstanceOf(
      OcrUnavailableError
    );
  });

  it('нет swift — OcrUnavailableError (graceful), а не падение', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'emoji-ocr-'));
    try {
      const recognize = visionOcrRecognizer({
        workDir,
        platform: 'darwin',
        swiftBin: join(workDir, 'no-such-swift-binary'),
      });
      await expect(
        recognize([{ ref: 'batch-901#1', png: Buffer.from('x') }])
      ).rejects.toBeInstanceOf(OcrUnavailableError);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('flattenForOcr кладёт картинку на белое поле', async () => {
    const png = await flattenForOcr(await toWebp(await colouredObject()));
    const { data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    // Corner pixel (top left) is the white field.
    expect([data[0], data[1], data[2]]).toEqual([255, 255, 255]);
  });
});
