// @vitest-environment node
import { canvas, inCircle } from './emoji-acceptance-helpers';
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACCEPT_COMMIT_PREFIX,
  type ManifestBatch,
} from '../../src/lib/services/emoji-batch-import';
import { OcrUnavailableError, type OcrRecognizer } from './emoji-acceptance';
import { runAcceptance } from './emoji-acceptance-run';

describe('runAcceptance: сквозная приёмка папки попытки', () => {
  let root: string;
  let attempt: string;
  let accept: string;
  let manifest: ManifestBatch[];

  // A 300×300 sheet, three columns of 100 px cells. Cells with an object are drawn; others stay empty.
  async function sheet(cells: number[], colour: [number, number, number]) {
    return canvas(300, 300, (x, y) => {
      const cell = Math.floor(y / 100) * 3 + Math.floor(x / 100) + 1;
      return cells.includes(cell) && inCircle(x % 100, y % 100, 50, 50, 30)
        ? [...colour, 255]
        : [0, 0, 0, 0];
    });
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
      expect(readFileSync(join(destination, 'batch-901', 'batch-901.png'))).toEqual(original);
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
    expect(readdirSync(accept).filter((name) => !name.startsWith('.'))).toEqual(['text-901']);
    expect(readdirSync(accept).some((name) => name.startsWith(ACCEPT_COMMIT_PREFIX))).toBe(true);
    expect(readdirSync(join(accept, 'text-901')).sort()).toEqual([
      'text-901-en.png',
      'text-901.png',
    ]);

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
