// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ManifestBatch } from '../../src/lib/services/emoji-batch-import';
import {
  ACCEPTANCE_LIMITS,
  OcrUnavailableError,
  checkPicture,
  decideBatch,
  flattenForOcr,
  hasReadableText,
  type CellRow,
  type OcrRecognizer,
} from './emoji-acceptance';
import { visionOcrRecognizer } from './emoji-acceptance-ocr';
import { runAcceptance } from './emoji-acceptance-run';

const SIZE = 256;

// RGBA canvas filled from a per-pixel function (x, y) => [r, g, b, a].
async function canvas(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number]
): Promise<Buffer> {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

const inCircle = (x: number, y: number, cx: number, cy: number, radius: number) =>
  (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;

// A coloured object with a transparent field: the shape the normalizer produces.
const colouredObject = () =>
  canvas(SIZE, SIZE, (x, y) => (inCircle(x, y, 128, 128, 90) ? [200, 40, 30, 255] : [0, 0, 0, 0]));

const toWebp = (png: Buffer) => sharp(png).webp({ quality: 82 }).toBuffer();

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

describe('runAcceptance: сквозная приёмка папки попытки', () => {
  let root: string;
  let attempt: string;
  let accept: string;
  let manifest: ManifestBatch[];

  // A 300×300 sheet, three columns of 100 px cells. Cells with an object are drawn; others stay empty.
  async function sheet(cells: number[], colour: [number, number, number]) {
    const data = Buffer.alloc(300 * 300 * 4);
    for (let y = 0; y < 300; y++) {
      for (let x = 0; x < 300; x++) {
        const column = Math.floor(x / 100);
        const row = Math.floor(y / 100);
        const cell = row * 3 + column + 1;
        const i = (y * 300 + x) * 4;
        if (cells.includes(cell) && inCircle(x % 100, y % 100, 50, 50, 30)) {
          data[i] = colour[0];
          data[i + 1] = colour[1];
          data[i + 2] = colour[2];
          data[i + 3] = 255;
        }
      }
    }
    return sharp(data, { raw: { width: 300, height: 300, channels: 4 } })
      .png()
      .toBuffer();
  }

  const fakeOcr =
    (texts: Record<string, string[]>): OcrRecognizer =>
    async (items) =>
      new Map(items.map((item) => [item.ref, texts[item.ref] ?? []]));

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'emoji-accept-'));
    attempt = join(root, 'attempt');
    accept = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });
    manifest = [
      {
        batch: 'batch-901',
        kind: 'universal',
        file: 'batch-901.png',
        cells: [
          {
            cell: 1,
            category: 'Овощи',
            name: 'Тест один',
            nameEn: 'Test one',
            hint: 'x',
            action: 'update-image',
          },
          {
            cell: 2,
            category: 'Овощи',
            name: 'Тест два',
            nameEn: 'Test two',
            hint: 'x',
            action: 'update-image',
          },
        ],
      } as ManifestBatch,
      {
        batch: 'text-901',
        kind: 'text',
        file: 'text-901.png',
        fileEn: 'text-901-en.png',
        cells: [
          {
            cell: 1,
            category: 'Молочные продукты',
            name: 'Кефир',
            nameEn: 'Kefir',
            hint: 'x',
            text: true,
            action: 'create',
          },
        ],
      } as ManifestBatch,
    ];
    writeFileSync(join(attempt, 'batch-901.png'), await sheet([1, 2], [200, 40, 30]));
    writeFileSync(join(attempt, 'text-901.png'), await sheet([1], [30, 90, 200]));
    writeFileSync(join(attempt, 'text-901-en.png'), await sheet([1], [30, 160, 60]));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('отклоняет конфликты выходов и ссылок до записи', async () => {
    const source = join(attempt, 'batch-901.png');
    const original = readFileSync(source);
    const review = join(root, 'collision-review');
    mkdirSync(join(review, 'ocr'), { recursive: true });
    const options = {
      dir: attempt,
      manifest,
      batchIds: ['batch-901'],
      attempt: 1,
      reviewDir: review,
      reportPath: join(root, 'collision.json'),
      ocrName: 'fake',
      ocr: fakeOcr({}),
    };
    await expect(runAcceptance({ ...options, reportPath: source })).rejects.toThrow();
    await expect(
      runAcceptance({ ...options, reportPath: join(review, 'batch-901-1.webp') })
    ).rejects.toThrow();
    await expect(
      runAcceptance({ ...options, reportPath: join(review, 'ocr', 'ocr-0001.png') })
    ).rejects.toThrow();
    const link = join(review, 'batch-901-1.webp');
    symlinkSync(source, link);
    await expect(runAcceptance(options)).rejects.toThrow();
    expect(readFileSync(source)).toEqual(original);
  });

  it('не публикует листы при ошибке записи отчёта', async () => {
    const destination = join(root, 'unwritable-accept');
    await expect(
      runAcceptance({
        dir: attempt,
        manifest,
        batchIds: ['batch-901'],
        attempt: 2,
        acceptDir: destination,
        reviewDir: join(root, 'unwritable-review'),
        reportPath: join(root, 'missing-parent', 'report.json'),
        ocrName: 'fake',
        ocr: fakeOcr({}),
      })
    ).rejects.toThrow();
    expect(existsSync(destination)).toBe(false);
  });

  it('публикует снимок исходника, прочитанный до OCR', async () => {
    const source = join(attempt, 'batch-901.png');
    const original = readFileSync(source);
    const destination = join(root, 'snapshot-accept');
    try {
      const report = await runAcceptance({
        dir: attempt,
        manifest,
        batchIds: ['batch-901'],
        attempt: 1,
        acceptDir: destination,
        reviewDir: join(root, 'snapshot-review'),
        reportPath: join(root, 'snapshot.json'),
        ocrName: 'fake',
        ocr: async (items) => {
          writeFileSync(source, Buffer.from('replaced during OCR'));
          return new Map(items.map((item) => [item.ref, []]));
        },
      });
      expect(report.accepted).toEqual(['batch-901']);
      expect(readFileSync(join(destination, 'batch-901.png'))).toEqual(original);
    } finally {
      writeFileSync(source, original);
    }
  }, 60_000);

  it('OCR нашёл текст на универсальной ячейке: пачка на повтор, текстовая принята без OCR', async () => {
    const reportPath = join(root, 'r1.json');
    const reviewDir = join(root, 'review1');
    const report = await runAcceptance({
      dir: attempt,
      manifest,
      attempt: 1,
      reviewDir,
      reportPath,
      ocrName: 'fake',
      ocr: fakeOcr({ 'batch-901#2': ['SALE'] }),
    });
    expect(report.status).toBe('ok');
    expect(report.retry).toEqual(['batch-901']);
    expect(report.accepted).toEqual(['text-901']);
    expect(report.manual).toEqual([]);
    expect(report.failures).toContainEqual({
      batch: 'batch-901',
      cell: 2,
      locale: 'ru',
      reason: 'ocr-text',
    });
    // Text batches are never sent to OCR.
    const text = report.batches.find((b) => b.batch === 'text-901');
    expect(text?.rows.every((r) => r.ocrTexts === undefined)).toBe(true);
    expect(existsSync(join(reviewDir, 'index.html'))).toBe(true);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).retry).toEqual(['batch-901']);
  }, 60_000);

  it('последняя попытка: непрошедшая пачка идёт в ручной список', async () => {
    const report = await runAcceptance({
      dir: attempt,
      manifest,
      attempt: 3,
      batchIds: ['batch-901'],
      reviewDir: join(root, 'review3'),
      reportPath: join(root, 'r3.json'),
      ocrName: 'fake',
      ocr: fakeOcr({ 'batch-901#2': ['SALE'] }),
    });
    expect(report.manual).toEqual(['batch-901']);
    expect(report.retry).toEqual([]);
  }, 60_000);

  it('принятые пачки копируются в отдельную папку; повторное копирование той же пачки отказано', async () => {
    const options = {
      dir: attempt,
      manifest,
      attempt: 1,
      acceptDir: accept,
      reviewDir: join(root, 'review-accept'),
      ocrName: 'fake',
      ocr: fakeOcr({}),
    };
    const first = await runAcceptance({
      ...options,
      reportPath: join(root, 'a1.json'),
      batchIds: ['text-901'],
    });
    expect(first.accepted).toEqual(['text-901']);
    expect(readdirSync(accept).sort()).toEqual(['text-901-en.png', 'text-901.png']);

    await expect(
      runAcceptance({ ...options, reportPath: join(root, 'a2.json'), batchIds: ['text-901'] })
    ).rejects.toThrow(/уже есть в --accept-dir/);
  }, 60_000);

  it('Swift недоступен: проверка заблокирована, в --accept-dir ничего не копируется', async () => {
    const blocked = join(root, 'accept-blocked');
    const report = await runAcceptance({
      dir: attempt,
      manifest,
      attempt: 1,
      acceptDir: blocked,
      reviewDir: join(root, 'review-blocked'),
      reportPath: join(root, 'blocked.json'),
      ocrName: 'fake',
      ocr: async () => {
        throw new OcrUnavailableError('swift не найден');
      },
    });
    expect(report.status).toBe('blocked-ocr-unavailable');
    expect(report.copied).toEqual([]);
    expect(report.failures).toContainEqual({
      batch: 'batch-901',
      cell: 1,
      locale: 'ru',
      reason: 'ocr-unavailable',
    });
    expect(existsSync(blocked)).toBe(false);
  }, 60_000);

  it('ошибка OCR закрывает картинку (fail closed), приёмка не падает', async () => {
    const report = await runAcceptance({
      dir: attempt,
      manifest,
      attempt: 2,
      reviewDir: join(root, 'review-err'),
      reportPath: join(root, 'err.json'),
      ocrName: 'fake',
      ocr: async () => {
        throw new Error('сбой');
      },
    });
    expect(report.status).toBe('ok');
    expect(report.ocrError).toBe('сбой');
    expect(report.retry).toEqual(['batch-901']);
    expect(report.failures).toContainEqual({
      batch: 'batch-901',
      cell: 1,
      locale: 'ru',
      reason: 'ocr-error',
    });
  }, 60_000);

  it('нет файлов пачки — все ячейки missing, пачка на повтор', async () => {
    const report = await runAcceptance({
      dir: attempt,
      manifest,
      attempt: 1,
      batchIds: ['text-901'],
      reviewDir: join(root, 'review-missing'),
      reportPath: join(root, 'missing.json'),
      ocrName: 'fake',
      ocr: fakeOcr({}),
    });
    // Present files only: the English sheet exists, so the text batch is accepted here.
    expect(report.accepted).toEqual(['text-901']);
    const absent = await runAcceptance({
      dir: join(root, 'empty-attempt'),
      manifest,
      attempt: 1,
      batchIds: ['text-901'],
      reviewDir: join(root, 'review-absent'),
      reportPath: join(root, 'absent.json'),
      ocrName: 'fake',
      ocr: fakeOcr({}),
    });
    expect(absent.retry).toEqual(['text-901']);
    expect(absent.failures.every((failure) => failure.reason === 'missing')).toBe(true);
  }, 60_000);
});
