// @vitest-environment node
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ACCEPT_COMMIT_PREFIX,
  ACCEPT_REPORT_PREFIX,
  ACCEPT_RUN_MARKER_FILE,
  type ManifestBatch,
} from '../../src/lib/services/emoji-batch-import';
import { TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';

const fsHooks = vi.hoisted(() => ({
  onOpenSync: null as ((path: string) => void) | null,
  onWriteFileSync: null as ((path: string) => void) | null,
  onRenameSync: null as ((oldPath: string, newPath: string) => void) | null,
  fdPaths: new Map<number, string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync(
      path: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2]
    ) {
      if (typeof path === 'string') fsHooks.onOpenSync?.(path);
      const fd = actual.openSync(path, flags, mode);
      if (typeof path === 'string') fsHooks.fdPaths.set(fd, path);
      return fd;
    },
    closeSync(fd: Parameters<typeof actual.closeSync>[0]) {
      fsHooks.fdPaths.delete(fd);
      return actual.closeSync(fd);
    },
    writeFileSync(
      file: Parameters<typeof actual.writeFileSync>[0],
      data: Parameters<typeof actual.writeFileSync>[1],
      options?: Parameters<typeof actual.writeFileSync>[2]
    ) {
      const targetPath =
        typeof file === 'string'
          ? file
          : typeof file === 'number'
            ? fsHooks.fdPaths.get(file)
            : undefined;
      if (targetPath) fsHooks.onWriteFileSync?.(targetPath);
      return actual.writeFileSync(file, data, options);
    },
    renameSync(
      oldPath: Parameters<typeof actual.renameSync>[0],
      newPath: Parameters<typeof actual.renameSync>[1]
    ) {
      if (typeof oldPath === 'string' && typeof newPath === 'string') {
        fsHooks.onRenameSync?.(oldPath, newPath);
      }
      return actual.renameSync(oldPath, newPath);
    },
  };
});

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
import { runAcceptance, type AcceptanceReport } from './emoji-acceptance-run';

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

describe('атомарная публикация пачек, откат при сбое, гонки и совместимость flat-dir', () => {
  const TSX_CLI = resolve(TOOL_REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
  const ACCEPTANCE_CLI = resolve(TOOL_REPO_ROOT, 'scripts/emoji-acceptance.ts');
  const IMPORT_CLI = resolve(TOOL_REPO_ROOT, 'scripts/emoji-import.ts');
  const repoManifest = JSON.parse(
    readFileSync(join(TOOL_REPO_ROOT, 'docs/emoji-batches/manifest.json'), 'utf8')
  ) as ManifestBatch[];
  const batch014 = repoManifest.find((b) => b.batch === 'batch-014')!;
  const batch015 = repoManifest.find((b) => b.batch === 'batch-015')!;
  const text011 = repoManifest.find((b) => b.batch === 'text-011')!;

  const tempDirs: string[] = [];
  afterEach(() => {
    fsHooks.onOpenSync = null;
    fsHooks.onWriteFileSync = null;
    fsHooks.onRenameSync = null;
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const visibleEntries = (dir: string) =>
    readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .sort();

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function sheet3x3(colour: [number, number, number]): Promise<Buffer> {
    const data = Buffer.alloc(300 * 300 * 4);
    for (let y = 0; y < 300; y++) {
      for (let x = 0; x < 300; x++) {
        const i = (y * 300 + x) * 4;
        if (inCircle(x % 100, y % 100, 50, 50, 30)) {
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

  // Use real text batch IDs so both CLIs can exercise publication without Apple Vision.
  async function writeTextBatch(
    dir: string,
    batch: string,
    colour: [number, number, number]
  ): Promise<Buffer> {
    const sheet = await sheet3x3(colour);
    writeFileSync(join(dir, `${batch}.png`), sheet);
    writeFileSync(join(dir, `${batch}-en.png`), sheet);
    return sheet;
  }

  function runImportCli(args: string[]) {
    return spawnSync(process.execPath, [TSX_CLI, IMPORT_CLI, ...args], {
      cwd: TOOL_REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
  }

  function runAcceptanceCli(args: string[]) {
    return spawnSync(process.execPath, [TSX_CLI, ACCEPTANCE_CLI, ...args], {
      cwd: TOOL_REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
  }

  const fakeOkOcr: OcrRecognizer = async (items) => new Map(items.map((item) => [item.ref, []]));

  it.each(['write', 'rename'] as const)(
    'отказ %s второй записи (ENOSPC) не оставляет частичной пачки и ложного copied; повтор успешен',
    async (faultPhase) => {
      const root = makeDir('emoji-atomic-enospc-');
      const attempt1 = join(root, 'attempt1');
      const attempt2 = join(root, 'attempt2');
      const acceptDir = join(root, 'accept');
      mkdirSync(attempt1, { recursive: true });
      mkdirSync(attempt2, { recursive: true });

      const batch014Png = await sheet3x3([200, 40, 30]);
      const batch015Png = await sheet3x3([180, 110, 30]);
      const text011RuPng = await sheet3x3([30, 90, 200]);
      const text011EnPng = await sheet3x3([30, 160, 60]);
      writeFileSync(join(attempt1, 'batch-014.png'), batch014Png);
      writeFileSync(join(attempt2, 'batch-015.png'), batch015Png);
      writeFileSync(join(attempt2, 'text-011.png'), text011RuPng);
      writeFileSync(join(attempt2, 'text-011-en.png'), text011EnPng);

      // Previously accepted batch must survive a failed publication of subsequent batches.
      const firstReport = await runAcceptance({
        dir: attempt1,
        manifest: [batch014, batch015, text011],
        batchIds: ['batch-014'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review1'),
        reportPath: join(root, 'report1.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      });
      expect(firstReport.accepted).toEqual(['batch-014']);
      expect(visibleEntries(acceptDir)).toEqual(['batch-014']);
      expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
        1
      );

      // Inject ENOSPC on the 2nd image write in staging or 2nd batch directory rename inside acceptDir.
      let seenImageWrites = 0;
      let seenDirRenames = 0;
      const enospc = Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
      });
      if (faultPhase === 'write') {
        fsHooks.onWriteFileSync = (filePath) => {
          if (filePath.startsWith(acceptDir) && /\.(png|jpg|jpeg|webp)$/i.test(filePath)) {
            seenImageWrites++;
            if (seenImageWrites === 2) throw enospc;
          }
        };
      } else {
        fsHooks.onRenameSync = (_oldPath, newPath) => {
          if (newPath === join(acceptDir, 'batch-015') || newPath === join(acceptDir, 'text-011')) {
            seenDirRenames++;
            if (seenDirRenames === 2) throw enospc;
          }
        };
      }

      const failedReportPath = join(root, 'report2.json');
      await expect(
        runAcceptance({
          dir: attempt2,
          manifest: [batch014, batch015, text011],
          batchIds: faultPhase === 'write' ? ['text-011'] : ['batch-015', 'text-011'],
          attempt: 2,
          acceptDir,
          reviewDir: join(root, 'review2'),
          reportPath: failedReportPath,
          ocrName: 'fake',
          ocr: fakeOkOcr,
        })
      ).rejects.toThrow('ENOSPC');

      fsHooks.onWriteFileSync = null;
      fsHooks.onRenameSync = null;

      // No false copied report, no partial batch, no leftover staging, previous batch intact.
      expect(existsSync(failedReportPath)).toBe(false);
      expect(visibleEntries(acceptDir)).toEqual(['batch-014']);
      expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
        1
      );
      expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014Png);

      // Actual emoji-import.ts read path must NOT see text-011, while batch-014 stays importable.
      const importDuringFailure = runImportCli([
        '--dir',
        acceptDir,
        '--batch',
        'batch-014,text-011',
        '--out',
        join(root, 'import-preview-failed'),
      ]);
      expect(importDuringFailure.status, importDuringFailure.stderr).toBe(0);
      expect(importDuringFailure.stdout).toContain('Missing: text-011');
      const failedPreviewHtml = readFileSync(
        join(root, 'import-preview-failed', 'preview.html'),
        'utf8'
      );
      expect(failedPreviewHtml).toContain('<td>batch-014#1</td>');
      expect(failedPreviewHtml).toContain('Нет файлов: text-011.');
      expect(failedPreviewHtml).not.toContain('<td>text-011#1</td>');
      expect(failedPreviewHtml).not.toContain('text-011-1.webp');

      // Retry succeeds and publishes both RU and EN cleanly inside <acceptDir>/text-011/.
      const retryReportPath = join(root, 'report2-retry.json');
      const retryReport = await runAcceptance({
        dir: attempt2,
        manifest: [batch014, batch015, text011],
        batchIds: ['text-011'],
        attempt: 2,
        acceptDir,
        reviewDir: join(root, 'review2-retry'),
        reportPath: retryReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      });
      expect(retryReport.accepted).toEqual(['text-011']);
      expect(retryReport.copied.sort()).toEqual([
        join(acceptDir, 'text-011', 'text-011-en.png'),
        join(acceptDir, 'text-011', 'text-011.png'),
      ]);
      const diskReport = JSON.parse(readFileSync(retryReportPath, 'utf8'));
      expect(diskReport.copied.sort()).toEqual(retryReport.copied.sort());
      expect(visibleEntries(acceptDir)).toEqual(['batch-014', 'text-011']);
      expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
        2
      );
      expect(readFileSync(join(acceptDir, 'text-011', 'text-011.png'))).toEqual(text011RuPng);
      expect(readFileSync(join(acceptDir, 'text-011', 'text-011-en.png'))).toEqual(text011EnPng);

      const importAfterRetry = runImportCli([
        '--dir',
        acceptDir,
        '--batch',
        'batch-014,text-011',
        '--out',
        join(root, 'import-preview-ok'),
      ]);
      expect(importAfterRetry.status, importAfterRetry.stderr).toBe(0);
      expect(importAfterRetry.stdout).not.toContain('Missing:');
      const okPreviewHtml = readFileSync(join(root, 'import-preview-ok', 'preview.html'), 'utf8');
      expect(okPreviewHtml).toContain('<td>batch-014#1</td>');
      expect(okPreviewHtml).toContain('<td>text-011#1</td>');
      expect(okPreviewHtml).toContain('text-011-1.webp');
      expect(okPreviewHtml).toContain('text-011-1-en.webp');
    },
    120_000
  );

  it('импорт не видит пачку во время публикации (staging, async-обход и сбой записи отчёта)', async () => {
    const root = makeDir('emoji-import-isolation-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // Completed batch-014 dir + active staging dir for text-011 (RU written, EN not yet finished).
    mkdirSync(join(acceptDir, 'batch-014'));
    writeFileSync(join(acceptDir, 'batch-014', 'batch-014.png'), batch014Png);
    const activeStage = join(acceptDir, '.accept-staging-text-011-inflight');
    mkdirSync(activeStage, { recursive: true });
    writeFileSync(join(activeStage, 'text-011.png'), text011RuPng);

    // Real CLI import must ignore staging dirs even when scanning asynchronously across batches.
    const importDuringStaging = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'batch-014,text-011',
      '--out',
      join(root, 'import-staging'),
    ]);
    expect(importDuringStaging.status, importDuringStaging.stderr).toBe(0);
    expect(importDuringStaging.stdout).toContain('Missing: text-011');
    const stagingHtml = readFileSync(join(root, 'import-staging', 'preview.html'), 'utf8');
    expect(stagingHtml).toContain('<td>batch-014#1</td>');
    expect(stagingHtml).toContain('Нет файлов: text-011.');
    expect(stagingHtml).not.toContain('<td>text-011#1</td>');

    // A failure while writing the report temp file must fail BEFORE renaming text-011 into place,
    // so text-011 never becomes transiently visible before rollback.
    let sawTargetDirDuringReportWrite = false;
    const reportPath = join(root, 'report-fail.json');
    fsHooks.onWriteFileSync = (filePath) => {
      if (filePath.includes('.report-fail.json.tmp-')) {
        sawTargetDirDuringReportWrite = existsSync(join(acceptDir, 'text-011'));
        throw Object.assign(new Error('ENOSPC: report write failed'), { code: 'ENOSPC' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, text011],
        batchIds: ['text-011'],
        attempt: 2,
        acceptDir,
        reviewDir: join(root, 'review-report-fail'),
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onWriteFileSync = null;

    expect(sawTargetDirDuringReportWrite).toBe(false);
    expect(existsSync(join(acceptDir, 'text-011'))).toBe(false);
    // Sibling staging dir from another process must remain untouched by this rollback.
    expect(existsSync(join(activeStage, 'text-011.png'))).toBe(true);
  }, 120_000);

  it('параллельный publisher не уничтожает данные предшественника (ни активный staging, ни готовую пачку)', async () => {
    const root = makeDir('emoji-parallel-publishers-');
    const attemptA = join(root, 'attempt-a');
    const attemptB = join(root, 'attempt-b');
    const acceptDir = join(root, 'accept');
    mkdirSync(attemptA, { recursive: true });
    mkdirSync(attemptB, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const batch014PngA = await sheet3x3([200, 40, 30]);
    const batch014PngB = await sheet3x3([190, 60, 40]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attemptA, 'batch-014.png'), batch014PngA);
    writeFileSync(join(attemptB, 'batch-014.png'), batch014PngB);
    writeFileSync(join(attemptB, 'text-011.png'), text011RuPng);
    writeFileSync(join(attemptB, 'text-011-en.png'), text011EnPng);

    // 1. Simulate Publisher A actively staging batch-015 while Publisher B fails on text-011:
    // Publisher B must NOT roll back or delete Publisher A's staging dir or completed batch-014.
    const siblingStage = join(acceptDir, '.accept-staging-batch-015-pubA');
    mkdirSync(siblingStage, { recursive: true });
    writeFileSync(join(siblingStage, 'batch-015.png'), batch014PngA);

    let writesB = 0;
    fsHooks.onWriteFileSync = (filePath) => {
      if (filePath.startsWith(acceptDir) && filePath.includes('text-011')) {
        writesB++;
        if (writesB === 2) {
          throw Object.assign(new Error('ENOSPC: publisher B write failed'), { code: 'ENOSPC' });
        }
      }
    };
    await expect(
      runAcceptance({
        dir: attemptB,
        manifest: [batch014, text011],
        batchIds: ['text-011'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review-b-fail'),
        reportPath: join(root, 'report-b-fail.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onWriteFileSync = null;

    expect(existsSync(join(siblingStage, 'batch-015.png'))).toBe(true);
    expect(readdirSync(acceptDir)).toEqual(['.accept-staging-batch-015-pubA']);

    // 2. Simulate two publishers racing on the SAME batch-014:
    // Publisher B passes the pre-check, and while Publisher B is staging batch-014, Publisher A
    // finishes publishing acceptDir/batch-014/batch-014.png first. Publisher B must fail without
    // overwriting or deleting Publisher A's batch-014 directory.
    let publisherAPublished = false;
    fsHooks.onWriteFileSync = (filePath) => {
      if (
        !publisherAPublished &&
        filePath.startsWith(join(acceptDir, '.accept-staging-batch-014-')) &&
        filePath.endsWith('batch-014.png')
      ) {
        publisherAPublished = true;
        mkdirSync(join(acceptDir, 'batch-014'));
        writeFileSync(join(acceptDir, 'batch-014', 'batch-014.png'), batch014PngA);
      }
    };
    await expect(
      runAcceptance({
        dir: attemptB,
        manifest: [batch014, text011],
        batchIds: ['batch-014'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review-race-same'),
        reportPath: join(root, 'report-race-same.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/уже есть в --accept-dir/);
    fsHooks.onWriteFileSync = null;

    expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014PngA);
    expect(existsSync(join(siblingStage, 'batch-015.png'))).toBe(true);
    // Publisher B cleaned up only its own staging dir, leaving no batch-014 staging remnants.
    expect(
      readdirSync(acceptDir).filter((name) => name.startsWith('.accept-staging-batch-014-'))
    ).toEqual([]);
  }, 60_000);

  it('старые плоские пачки читаются, а неполная плоская text-пачка без EN отклоняется', async () => {
    const root = makeDir('emoji-legacy-flat-');
    const legacyDir = join(root, 'legacy-flat');
    const mixedDir = join(root, 'mixed');
    const orphanDir = join(root, 'orphan-ru');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(join(mixedDir, 'text-011'), { recursive: true });
    mkdirSync(orphanDir, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);

    // Pure legacy flat-dir layout.
    writeFileSync(join(legacyDir, 'batch-014.png'), batch014Png);
    writeFileSync(join(legacyDir, 'text-011.png'), text011RuPng);
    writeFileSync(join(legacyDir, 'text-011-en.png'), text011EnPng);

    const importFlat = runImportCli([
      '--dir',
      legacyDir,
      '--batch',
      'batch-014,text-011',
      '--out',
      join(root, 'import-flat'),
    ]);
    expect(importFlat.status, importFlat.stderr).toBe(0);
    expect(importFlat.stdout).not.toContain('Missing:');
    const flatHtml = readFileSync(join(root, 'import-flat', 'preview.html'), 'utf8');
    expect(flatHtml).toContain('<td>batch-014#1</td>');
    expect(flatHtml).toContain('<td>text-011#1</td>');
    expect(flatHtml).toContain('text-011-1.webp');
    expect(flatHtml).toContain('text-011-1-en.webp');

    // Mixed layout: old flat batch-014 alongside new per-batch subdir text-011.
    writeFileSync(join(mixedDir, 'batch-014.png'), batch014Png);
    writeFileSync(join(mixedDir, 'text-011', 'text-011.png'), text011RuPng);
    writeFileSync(join(mixedDir, 'text-011', 'text-011-en.png'), text011EnPng);

    const importMixed = runImportCli([
      '--dir',
      mixedDir,
      '--batch',
      'batch-014,text-011',
      '--out',
      join(root, 'import-mixed'),
    ]);
    expect(importMixed.status, importMixed.stderr).toBe(0);
    expect(importMixed.stdout).not.toContain('Missing:');
    const mixedHtml = readFileSync(join(root, 'import-mixed', 'preview.html'), 'utf8');
    expect(mixedHtml).toContain('<td>batch-014#1</td>');
    expect(mixedHtml).toContain('<td>text-011#1</td>');

    // Legacy flat RU-only orphan must still be rejected by hasCompleteBatchFiles.
    writeFileSync(join(orphanDir, 'text-011.png'), text011RuPng);
    const importOrphanRu = runImportCli([
      '--dir',
      orphanDir,
      '--batch',
      'text-011',
      '--out',
      join(root, 'import-orphan'),
    ]);
    expect(importOrphanRu.status, importOrphanRu.stderr).toBe(0);
    expect(importOrphanRu.stdout).toContain('Missing: text-011');
    const orphanHtml = readFileSync(join(root, 'import-orphan', 'preview.html'), 'utf8');
    expect(orphanHtml).toContain('Нет файлов: text-011.');
    expect(orphanHtml).not.toContain('<td>text-011#1</td>');
    expect(orphanHtml).not.toContain('text-011-1.webp');
  }, 120_000);

  it('отклоняет перезапись nested batch source и outputs внутри source/готовых/резервных batch dirs в каждом режиме', async () => {
    const root = makeDir('emoji-nested-collision-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const nestedSourceDir = join(attempt, 'batch-901');
    const unselectedSourceDir = join(attempt, 'batch-902');
    mkdirSync(nestedSourceDir, { recursive: true });
    mkdirSync(unselectedSourceDir, { recursive: true });

    const miniManifest: ManifestBatch[] = [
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
        ],
      },
      {
        batch: 'batch-902',
        kind: 'universal',
        file: 'batch-902.png',
        cells: [
          {
            cell: 1,
            category: 'Овощи',
            name: 'Тест два',
            nameEn: 'Test two',
            hint: 'x',
            action: 'update-image',
          },
        ],
      },
    ];

    const sourceBytes = await toWebp(await colouredObject());
    const nestedCell = join(nestedSourceDir, 'batch-901-1.webp');
    const unselectedCell = join(unselectedSourceDir, 'batch-902-1.webp');
    writeFileSync(nestedCell, sourceBytes);
    writeFileSync(unselectedCell, sourceBytes);

    // 1. Without --accept-dir: reviewDir === source batch dir (direct, parent symlink, and nested) must fail.
    const symlinkReview = join(root, 'review-symlink');
    symlinkSync(nestedSourceDir, symlinkReview);
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        reviewDir: symlinkReview,
        reportPath: join(root, 'report.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/ссылка/);
    for (const reviewDir of [
      nestedSourceDir,
      join(nestedSourceDir, 'sub'),
      join(symlinkReview, 'sub'),
    ]) {
      await expect(
        runAcceptance({
          dir: attempt,
          manifest: miniManifest,
          batchIds: ['batch-901'],
          attempt: 1,
          reviewDir,
          reportPath: join(root, 'report.json'),
          ocrName: 'fake',
          ocr: fakeOkOcr,
        })
      ).rejects.toThrow(/каталога пачки/);
    }

    // 2. Hard link in another reviewDir pointing to nested source (without and with --accept-dir) must fail by inode.
    const hardlinkReview = join(root, 'hardlink-review');
    mkdirSync(hardlinkReview, { recursive: true });
    linkSync(nestedCell, join(hardlinkReview, 'batch-901-1.webp'));
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        reviewDir: hardlinkReview,
        reportPath: join(root, 'report-hl.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/Конфликт файлов/);
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        acceptDir,
        reviewDir: hardlinkReview,
        reportPath: join(root, 'report-hl-accept.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/Конфликт файлов/);

    // 3. Report or review inside an unselected source batch dir or a reserved/ready accept batch dir must fail BEFORE creating anything.
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        reviewDir: join(root, 'ok-review-1'),
        reportPath: join(unselectedSourceDir, 'report.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/каталога пачки/);

    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        acceptDir,
        reviewDir: join(acceptDir, 'batch-901', 'review'),
        reportPath: join(root, 'report-nested-accept.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/каталога пачки/);
    expect(existsSync(join(acceptDir, 'batch-901'))).toBe(false);

    // Retry with valid reviewDir & reportPath succeeds and keeps nested sources intact; subsequent review inside ready accept batch dir is also rejected.
    const okReport = await runAcceptance({
      dir: attempt,
      manifest: miniManifest,
      batchIds: ['batch-901'],
      attempt: 1,
      acceptDir,
      reviewDir: join(root, 'ok-review-2'),
      reportPath: join(root, 'report-ok.json'),
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(okReport.accepted).toEqual(['batch-901']);
    expect(readFileSync(nestedCell)).toEqual(sourceBytes);
    expect(readFileSync(unselectedCell)).toEqual(sourceBytes);

    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-902'],
        attempt: 1,
        acceptDir,
        reviewDir: join(acceptDir, 'batch-901'),
        reportPath: join(root, 'report-ready-collision.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/каталога пачки/);
  }, 60_000);

  it('сбой второго rename отчёта восстанавливает прежний HTML и права 0600, не откатывает зафиксированную пачку и чистит битый tmp', async () => {
    const root = makeDir('emoji-report-restore-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // Pre-existing v1 reports with restrictive 0600 permissions.
    const prevHtml = '<!doctype html><html><body>v1-html</body></html>\n';
    const prevReport = '{"version":1,"accepted":[]}\n';
    writeFileSync(htmlPath, prevHtml, { mode: 0o600 });
    writeFileSync(reportPath, prevReport, { mode: 0o600 });
    chmodSync(htmlPath, 0o600);
    chmodSync(reportPath, 0o600);

    // 1. Fail 2nd rename (reportPath) in publish mode while BOTH reports already exist.
    fsHooks.onRenameSync = (_oldPath, newPath) => {
      if (newPath === reportPath) {
        throw Object.assign(new Error('ENOSPC: report rename failed'), { code: 'ENOSPC' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        acceptDir,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onRenameSync = null;

    expect(readFileSync(htmlPath, 'utf8')).toBe(prevHtml);
    expect(readFileSync(reportPath, 'utf8')).toBe(prevReport);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    // `.accept-commit-*` was already observable before report rename failed -> never roll back.
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );

    // 2. Report-only mode: fail 2nd rename when --report points to an existing directory (EISDIR).
    const dirReportPath = join(root, 'report-as-dir');
    mkdirSync(dirReportPath);
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        reviewDir,
        reportPath: dirReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow();
    expect(readFileSync(htmlPath, 'utf8')).toBe(prevHtml);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);

    // 3. Post-creation write failure in writeAtomicTemp must unlink its partial temp file.
    fsHooks.onWriteFileSync = (filePath) => {
      if (filePath.includes('.report.json.tmp-')) {
        throw Object.assign(new Error('ENOSPC: partial write failed'), { code: 'ENOSPC' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onWriteFileSync = null;
    expect(readdirSync(root).filter((name) => name.startsWith('.report.json.tmp-'))).toEqual([]);

    // 4. Retry succeeds and preserves 0600 permissions on replaced reports.
    const okReport = await runAcceptance({
      dir: attempt,
      manifest: [text011],
      batchIds: ['text-011'],
      attempt: 1,
      acceptDir,
      reviewDir,
      reportPath,
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(okReport.accepted).toEqual(['text-011']);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
  }, 60_000);

  it('импорт не видит опубликованную пачку до commit marker; сбой commit marker откатывает пачки и отчёты; actual CLI acceptance/import', async () => {
    const root = makeDir('emoji-commit-marker-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    mkdirSync(attempt, { recursive: true });

    const batch015Png = await sheet3x3([180, 110, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'batch-015.png'), batch015Png);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Mid-publish window: batch-015 has been renamed into acceptDir with `.accept-run`, BEFORE
    // `.accept-commit-<runId>` exists. Real emoji-import.ts CLI must NOT see batch-015, and when
    // commit marker rename fails, both batch-015/text-011 and the reports are rolled back cleanly.
    let importPreviewDuringUncommitted: ReturnType<typeof runImportCli> | undefined;
    fsHooks.onRenameSync = (_oldPath, newPath) => {
      if (newPath === join(acceptDir, 'text-011')) {
        importPreviewDuringUncommitted = runImportCli([
          '--dir',
          acceptDir,
          '--batch',
          'batch-015,text-011',
          '--out',
          join(root, 'import-uncommitted'),
        ]);
      }
      if (newPath.startsWith(join(acceptDir, ACCEPT_COMMIT_PREFIX))) {
        throw Object.assign(new Error('EIO: commit marker failed'), { code: 'EIO' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch015, text011],
        batchIds: ['batch-015', 'text-011'],
        attempt: 1,
        acceptDir,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('EIO');
    fsHooks.onRenameSync = null;

    expect(importPreviewDuringUncommitted?.status).toBe(0);
    expect(importPreviewDuringUncommitted?.stdout).toContain('Missing: batch-015, text-011');
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(join(reviewDir, 'index.html'))).toBe(false);
    expect(visibleEntries(acceptDir)).toEqual([]);

    // 2. Actual CLI acceptance (`scripts/emoji-acceptance.ts`) rejects nested review dir before writing,
    // then succeeds for text-011 and actual CLI import (`scripts/emoji-import.ts`) reads it cleanly.
    const cliRejected = runAcceptanceCli([
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      join(acceptDir, 'text-011', 'review'),
      '--report',
      reportPath,
    ]);
    expect(cliRejected.status).toBe(1);
    expect(existsSync(join(acceptDir, 'text-011'))).toBe(false);

    const cliOk = runAcceptanceCli([
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ]);
    expect(cliOk.status, cliOk.stderr).toBe(0);
    expect(existsSync(join(acceptDir, 'text-011', ACCEPT_RUN_MARKER_FILE))).toBe(false);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );

    const cliImport = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-011',
      '--out',
      join(root, 'import-after-cli'),
    ]);
    expect(cliImport.status, cliImport.stderr).toBe(0);
    expect(cliImport.stdout).not.toContain('Missing:');
    const cliHtml = readFileSync(join(root, 'import-after-cli', 'preview.html'), 'utf8');
    expect(cliHtml).toContain('<td>text-011#1</td>');
    expect(cliHtml).toContain('text-011-1-en.webp');
  }, 120_000);

  it('B1: SIGKILL до и после commit marker оставляет согласованные отчёт/импорт и безопасный повтор без порчи чужих пачек', async () => {
    const root = makeDir('emoji-b1-sigkill-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const text009Png = await writeTextBatch(attempt, 'text-009', [200, 40, 30]);
    const text010Png = await writeTextBatch(attempt, 'text-010', [180, 110, 30]);
    await writeTextBatch(attempt, 'text-011', [30, 90, 200]);

    // 1. Seed already-committed text-009 and an active sibling staging dir for text-010.
    const committedReport = runAcceptanceCli([
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-009',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ]);
    expect(committedReport.status, committedReport.stderr).toBe(0);
    const priorReportContent = readFileSync(reportPath, 'utf8');
    expect(JSON.parse(priorReportContent).accepted).toEqual(['text-009']);

    const siblingStage = join(acceptDir, '.accept-staging-text-010-active');
    mkdirSync(siblingStage, { recursive: true });
    writeFileSync(join(siblingStage, 'text-010.png'), text010Png);

    // 2. Kill CLI with SIGKILL right before `.accept-commit-*` rename (pre-commit window).
    const killBeforePreload = join(root, 'kill-before-marker.cjs');
    writeFileSync(
      killBeforePreload,
      `const fs = require('node:fs');
const { basename } = require('node:path');
const origRename = fs.renameSync;
fs.renameSync = function(from, to) {
  if (basename(to).startsWith('.accept-commit-')) process.kill(process.pid, 'SIGKILL');
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );
    const textArgs = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    const crashBefore = spawnSync(
      process.execPath,
      ['--require', killBeforePreload, '--import', 'tsx', ACCEPTANCE_CLI, ...textArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 60_000 }
    );
    expect(crashBefore.signal, crashBefore.stderr).toBe('SIGKILL');

    // Before commit marker: report must NOT declare text-011 copied/ready; prior report stays intact.
    expect(readFileSync(reportPath, 'utf8')).toBe(priorReportContent);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );

    // Import preview must NOT see uncommitted text-011, while committed text-009 stays readable.
    const importDuringCrash = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-009,text-011',
      '--out',
      join(root, 'import-after-precommit-kill'),
    ]);
    expect(importDuringCrash.status, importDuringCrash.stderr).toBe(0);
    expect(importDuringCrash.stdout).toContain('Missing: text-011');
    const crashPreviewHtml = readFileSync(
      join(root, 'import-after-precommit-kill', 'preview.html'),
      'utf8'
    );
    expect(crashPreviewHtml).toContain('<td>text-009#1</td>');
    expect(crashPreviewHtml).not.toContain('<td>text-011#1</td>');

    // Retrying the EXACT same CLI command recovers the incomplete attempt and succeeds cleanly.
    const retryOk = runAcceptanceCli(textArgs);
    expect(retryOk.status, retryOk.stderr).toBe(0);
    const afterRetryReport = JSON.parse(readFileSync(reportPath, 'utf8'));
    expect(afterRetryReport.accepted).toEqual(['text-011']);
    expect(afterRetryReport.copied.sort()).toEqual([
      join(acceptDir, 'text-011', 'text-011-en.png'),
      join(acceptDir, 'text-011', 'text-011.png'),
    ]);
    expect(readFileSync(join(acceptDir, 'text-009', 'text-009.png'))).toEqual(text009Png);
    expect(readFileSync(join(acceptDir, 'text-009', 'text-009-en.png'))).toEqual(text009Png);
    expect(readFileSync(join(siblingStage, 'text-010.png'))).toEqual(text010Png);

    const importAfterRetry = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-009,text-011',
      '--out',
      join(root, 'import-after-retry'),
    ]);
    expect(importAfterRetry.status, importAfterRetry.stderr).toBe(0);
    expect(importAfterRetry.stdout).not.toContain('Missing:');
    const okHtml = readFileSync(join(root, 'import-after-retry', 'preview.html'), 'utf8');
    expect(okHtml).toContain('<td>text-009#1</td>');
    expect(okHtml).toContain('<td>text-011#1</td>');

    // 3. Kill CLI with SIGKILL AFTER `.accept-commit-*` rename succeeds (on text-010).
    const killAfterPreload = join(root, 'kill-after-marker.cjs');
    writeFileSync(
      killAfterPreload,
      `const fs = require('node:fs');
const { basename } = require('node:path');
const origRename = fs.renameSync;
fs.renameSync = function(from, to) {
  const res = origRename.apply(this, arguments);
  if (basename(to).startsWith('.accept-commit-')) process.kill(process.pid, 'SIGKILL');
  return res;
};
require('node:module').syncBuiltinESMExports();
`
    );
    const text010Args = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-010',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    const crashAfter = spawnSync(
      process.execPath,
      ['--require', killAfterPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...text010Args],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 60_000 }
    );
    expect(crashAfter.signal, crashAfter.stderr).toBe('SIGKILL');

    // Post-commit marker exists -> import sees text-010, retry with the same inputs safely
    // restores external JSON/HTML without overwriting committed text-010, and a subsequent
    // retry refuses re-publishing the already-recovered batch.
    const importAfterPostCommitKill = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-010',
      '--out',
      join(root, 'import-after-postcommit-kill'),
    ]);
    expect(importAfterPostCommitKill.status, importAfterPostCommitKill.stderr).toBe(0);
    expect(importAfterPostCommitKill.stdout).not.toContain('Missing:');
    expect(
      readFileSync(join(root, 'import-after-postcommit-kill', 'preview.html'), 'utf8')
    ).toContain('<td>text-010#1</td>');

    const retryCommitted = runAcceptanceCli(text010Args);
    expect(retryCommitted.status, retryCommitted.stderr).toBe(0);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-010']);
    expect(readFileSync(join(reviewDir, 'index.html'), 'utf8')).toContain('text-010 — принято');
    expect(existsSync(join(acceptDir, 'text-010', ACCEPT_RUN_MARKER_FILE))).toBe(false);
    expect(readFileSync(join(acceptDir, 'text-010', 'text-010.png'))).toEqual(text010Png);
    expect(readFileSync(join(acceptDir, 'text-010', 'text-010-en.png'))).toEqual(text010Png);

    const retryAlreadyRecovered = runAcceptanceCli(text010Args);
    expect(retryAlreadyRecovered.status).toBe(1);
    expect(retryAlreadyRecovered.stderr).toMatch(/уже есть в --accept-dir/);
    expect(readFileSync(join(acceptDir, 'text-010', 'text-010.png'))).toEqual(text010Png);
  }, 240_000);

  it('B2: конкурентный запуск с общими report/HTML и EIO rollback не затирает чужие отчёты и отпускает блокировку', async () => {
    const root = makeDir('emoji-b2-concurrent-eio-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    writeFileSync(reportPath, '{"generation":"before"}\n');
    writeFileSync(htmlPath, '<!doctype html><html><body>before</body></html>\n');
    await writeTextBatch(attempt, 'text-010', [180, 110, 30]);
    await writeTextBatch(attempt, 'text-011', [30, 90, 200]);

    // 1. Real CLI A pauses right before commit marker, while real CLI B attempts to share report/reviewDir,
    // then A receives EIO and rolls back.
    const readyFile = join(root, 'a-ready');
    const goFile = join(root, 'a-go');
    const faultPreload = join(root, 'pause-and-eio.cjs');
    writeFileSync(
      faultPreload,
      `const fs = require('node:fs');
const { basename } = require('node:path');
const origRename = fs.renameSync;
const sab = new SharedArrayBuffer(4);
const view = new Int32Array(sab);
fs.renameSync = function(from, to) {
  if (basename(to).startsWith('.accept-commit-')) {
    fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
    const deadline = Date.now() + 45000;
    while (!fs.existsSync(${JSON.stringify(goFile)}) && Date.now() < deadline) {
      Atomics.wait(view, 0, 0, 25);
    }
    if (!fs.existsSync(${JSON.stringify(goFile)})) throw Error('test gate timed out');
    throw Object.assign(new Error('EIO: synthetic commit marker error'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const procA = spawn(
      process.execPath,
      [
        '--require',
        faultPreload,
        '--import',
        'tsx',
        ACCEPTANCE_CLI,
        '--dir',
        attempt,
        '--attempt',
        '1',
        '--batch',
        'text-010',
        '--accept-dir',
        acceptDir,
        '--review-dir',
        reviewDir,
        '--report',
        reportPath,
      ],
      { cwd: TOOL_REPO_ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stderrA = '';
    procA.stderr.on('data', (chunk) => {
      stderrA += String(chunk);
    });
    const exitA = new Promise<number | null>((resolveExit) => {
      procA.once('close', (code) => resolveExit(code));
    });

    const argsB = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    try {
      // Run B only once A is paused with the shared output locks held.
      const waitDeadline = Date.now() + 60_000;
      while (
        !existsSync(readyFile) &&
        procA.exitCode === null &&
        procA.signalCode === null &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(readyFile), stderrA || 'CLI A did not reach the marker rename').toBe(true);

      const concurrentB = runAcceptanceCli(argsB);
      expect(concurrentB.status, concurrentB.stderr).toBe(1);
      expect(concurrentB.stderr).toContain('уже используется другим запуском приёмки');
    } finally {
      if (existsSync(readyFile)) writeFileSync(goFile, 'go');
      else procA.kill('SIGKILL');
      await exitA;
    }

    expect(await exitA).toBe(1);
    expect(stderrA).toContain('EIO: synthetic commit marker error');
    expect(readFileSync(reportPath, 'utf8')).toBe('{"generation":"before"}\n');
    expect(readFileSync(htmlPath, 'utf8')).toBe(
      '<!doctype html><html><body>before</body></html>\n'
    );
    expect(visibleEntries(acceptDir)).toEqual([]);

    // After A rolls back, B can acquire the same locks and publish its own batch and reports.
    const retryB = runAcceptanceCli(argsB);
    expect(retryB.status, retryB.stderr).toBe(0);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);

    const importB = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-010,text-011',
      '--out',
      join(root, 'import-b2'),
    ]);
    expect(importB.status, importB.stderr).toBe(0);
    expect(importB.stdout).toContain('Missing: text-010');
    expect(importB.stdout).not.toContain('text-011');
    expect(readFileSync(join(root, 'import-b2', 'preview.html'), 'utf8')).toContain(
      '<td>text-011#1</td>'
    );
  }, 180_000);

  it('защищает активную чужую незафиксированную пачку и чистит все пачки упавшей multi-batch транзакции', async () => {
    const root = makeDir('emoji-orphan-scope-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const batch015Png = await sheet3x3([180, 110, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'batch-014.png'), batch014Png);
    writeFileSync(join(attempt, 'batch-015.png'), batch015Png);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Live sibling uncommitted batch-014 (with live PID lock) must NOT be deleted or overwritten.
    const liveRunId = `${process.pid}-999999999-live`;
    mkdirSync(join(acceptDir, 'batch-014'), { recursive: true });
    writeFileSync(join(acceptDir, 'batch-014', 'batch-014.png'), batch014Png);
    writeFileSync(join(acceptDir, 'batch-014', ACCEPT_RUN_MARKER_FILE), `${liveRunId}\n`);
    writeFileSync(
      join(acceptDir, `.accept-run-lock-${liveRunId}`),
      JSON.stringify({ pid: process.pid, runId: liveRunId }) + '\n'
    );

    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015, text011],
        batchIds: ['batch-014'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review-live'),
        reportPath: join(root, 'report-live.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/выполняется другим процессом/);
    expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014Png);
    expect(existsSync(join(acceptDir, `.accept-run-lock-${liveRunId}`))).toBe(true);

    // 2. Dead multi-batch crash (batch-015 + text-011 with dead PID lock) is cleaned up cleanly when retrying batch-015.
    const deadRunId = '99999999-111111111-dead';
    mkdirSync(join(acceptDir, 'batch-015'), { recursive: true });
    writeFileSync(join(acceptDir, 'batch-015', 'batch-015.png'), batch015Png);
    writeFileSync(join(acceptDir, 'batch-015', ACCEPT_RUN_MARKER_FILE), `${deadRunId}\n`);
    mkdirSync(join(acceptDir, 'text-011'), { recursive: true });
    writeFileSync(join(acceptDir, 'text-011', 'text-011.png'), text011RuPng);
    writeFileSync(join(acceptDir, 'text-011', ACCEPT_RUN_MARKER_FILE), `${deadRunId}\n`);
    writeFileSync(
      join(acceptDir, `.accept-run-lock-${deadRunId}`),
      JSON.stringify({ pid: 99999999, runId: deadRunId }) + '\n'
    );

    const retry015 = await runAcceptance({
      dir: attempt,
      manifest: [batch014, batch015, text011],
      batchIds: ['batch-015'],
      attempt: 1,
      acceptDir,
      reviewDir: join(root, 'review-015'),
      reportPath: join(root, 'report-015.json'),
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(retry015.accepted).toEqual(['batch-015']);
    expect(existsSync(join(acceptDir, 'text-011'))).toBe(false);
    expect(existsSync(join(acceptDir, `.accept-run-lock-${deadRunId}`))).toBe(false);
    // Live sibling batch-014 remained untouched.
    expect(existsSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toBe(true);
    expect(existsSync(join(acceptDir, `.accept-run-lock-${liveRunId}`))).toBe(true);
  }, 60_000);

  it('игнорирует старые lock-файлы и не перезаписывает чужой HTML при откате', async () => {
    const root = makeDir('emoji-stale-lock-nonclobber-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // Legacy PID files do not participate in directory locking.
    writeFileSync(
      join(root, '.report.json.lock'),
      JSON.stringify({ pid: 99999999, runId: '99999999-1-stale' }) + '\n'
    );
    writeFileSync(
      join(reviewDir, '.acceptance.lock'),
      JSON.stringify({ pid: 99999999, runId: '99999999-1-stale' }) + '\n'
    );
    writeFileSync(htmlPath, 'initial-html');

    // 2. If another writer replaces htmlPath right before reportPath rename fails, rollback must NOT clobber it.
    let replacedHtml = false;
    fsHooks.onRenameSync = (_from, to) => {
      if (to === reportPath && !replacedHtml) {
        replacedHtml = true;
        fsHooks.onRenameSync = null;
        rmSync(htmlPath);
        writeFileSync(htmlPath, 'external-winner-html');
        throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        acceptDir,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('EIO');
    fsHooks.onRenameSync = null;

    expect(readFileSync(htmlPath, 'utf8')).toBe('external-winner-html');
    expect(existsSync(join(root, '.report.json.lock'))).toBe(true);
    expect(existsSync(join(reviewDir, '.acceptance.lock'))).toBe(true);
  }, 60_000);

  it('после SIGKILL только один из двух процессов получает общий каталог вывода', async () => {
    const root = makeDir('emoji-atomic-directory-lock-');
    const attempt = join(root, 'input');
    const output = join(root, 'new-output');
    const reviewDir = join(output, 'review');
    const reportPath = join(output, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const preload = join(root, 'pause-before-html.cjs');
    const release = join(root, 'release');
    mkdirSync(attempt);
    const sheet = await sheet3x3([30, 90, 200]);
    writeFileSync(join(attempt, 'text-011.png'), sheet);
    writeFileSync(join(attempt, 'text-011-en.png'), sheet);
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const original = fs.renameSync;
fs.renameSync = function(from, to) {
  if (to === ${JSON.stringify(htmlPath)}) {
    fs.writeFileSync(process.env.ACCEPTANCE_TEST_READY, '');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 45000;
    while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
      Atomics.wait(wait, 0, 0, 25);
    }
    if (!fs.existsSync(${JSON.stringify(release)})) throw Error('test gate timed out');
  }
  return original.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const baseArgs = ['--dir', attempt, '--batch', 'text-011'];
    const outputArgs = ['--review-dir', reviewDir, '--report', reportPath];
    const children: ReturnType<typeof spawn>[] = [];
    const start = (id: string) => {
      const ready = join(root, `ready-${id}`);
      const child = spawn(
        process.execPath,
        ['--require', preload, '--import', 'tsx', ACCEPTANCE_CLI, ...baseArgs, ...outputArgs],
        {
          cwd: TOOL_REPO_ROOT,
          env: { ...process.env, ACCEPTANCE_TEST_READY: ready },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );
      children.push(child);
      let stderr = '';
      child.stderr!.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const exited = new Promise<{
        id: string;
        code: number | null;
        signal: string | null;
        stderr: string;
      }>((resolveExit, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolveExit({ id, code, signal, stderr }));
      });
      return { ready, child, exited };
    };
    const waitUntilReady = async (path: string) => {
      const deadline = Date.now() + 60_000;
      while (!existsSync(path) && Date.now() < deadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      expect(existsSync(path)).toBe(true);
    };

    try {
      const original = start('original');
      await waitUntilReady(original.ready);
      original.child.kill('SIGKILL');
      expect((await original.exited).signal).toBe('SIGKILL');

      const first = start('first');
      const second = start('second');
      const loser = await Promise.race([first.exited, second.exited]);
      expect(loser.code, loser.stderr).toBe(1);
      expect(loser.stderr).toContain('уже используется другим запуском приёмки');
      const winner = loser.id === 'first' ? second : first;
      await waitUntilReady(winner.ready);
      expect(existsSync(loser.id === 'first' ? first.ready : second.ready)).toBe(false);

      // The other invocation uses the live HTML target as its JSON report.
      const crossRole = runAcceptanceCli([
        ...baseArgs,
        '--review-dir',
        join(root, 'other-review'),
        '--report',
        htmlPath,
      ]);
      expect(crossRole.status).toBe(1);
      expect(crossRole.stderr).toContain('уже используется другим запуском приёмки');

      writeFileSync(release, '');
      const completed = await winner.exited;
      expect(completed.code, completed.stderr).toBe(0);
      expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
      expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-011']);
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  }, 180_000);

  it('отклоняет поддельные поля восстановления и строит отчёты из проверенных строк', async () => {
    const root = makeDir('emoji-untrusted-pending-report-');
    const dir = join(root, 'input');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const outside = join(root, 'outside');
    mkdirSync(dir);
    mkdirSync(outside);
    const sheet = await sheet3x3([30, 90, 200]);
    writeFileSync(join(dir, 'text-011.png'), sheet);
    writeFileSync(join(dir, 'text-011-en.png'), sheet);
    const outsideMarker = join(outside, ACCEPT_RUN_MARKER_FILE);
    writeFileSync(outsideMarker, 'foreign-marker');

    const options = {
      dir,
      acceptDir,
      reviewDir,
      reportPath,
      attempt: 1,
      manifest: [text011],
      ocrName: 'fake',
      ocr: fakeOkOcr,
    };
    fsHooks.onRenameSync = (_from, to) => {
      if (to === reportPath) throw new Error('test: interrupted report publication');
    };
    await expect(runAcceptance(options)).rejects.toThrow('interrupted report publication');
    fsHooks.onRenameSync = null;

    const entries = readdirSync(acceptDir).filter((name) => name.startsWith(ACCEPT_REPORT_PREFIX));
    expect(entries).toHaveLength(1);
    const pendingPath = join(acceptDir, entries[0]);
    const original = readFileSync(pendingPath, 'utf8');
    const readRecord = () =>
      JSON.parse(original) as {
        runId: string;
        canonicalHtmlPath: string;
        htmlContent?: string;
        reportContent?: string;
        report: AcceptanceReport;
      };
    const mutations: ((record: ReturnType<typeof readRecord>) => void)[] = [
      (record) => {
        record.runId = 'other-run';
      },
      (record) => {
        record.canonicalHtmlPath = join(outside, 'index.html');
      },
      (record) => {
        record.report.accepted.push('../outside');
      },
      (record) => {
        record.report.copied[0] = join(outside, 'text-011.png');
      },
      (record) => {
        record.report.batches[0].rows[0].cell = 9999;
      },
      (record) => {
        record.report.batches[0].rows[0].bytes = '<script>injected()</script>' as unknown as number;
      },
      (record) => {
        record.report.batches[0].rows[0].reasons = ['constructor' as CellRow['reasons'][number]];
      },
    ];
    for (const mutate of mutations) {
      const forged = readRecord();
      mutate(forged);
      writeFileSync(pendingPath, JSON.stringify(forged));
      await expect(runAcceptance(options)).rejects.toThrow(/некорректная запись восстановления/i);
      expect(readFileSync(outsideMarker, 'utf8')).toBe('foreign-marker');
      expect(existsSync(join(outside, 'index.html'))).toBe(false);
      expect(existsSync(reportPath)).toBe(false);
      expect(existsSync(htmlPath)).toBe(false);
    }

    const record = readRecord();
    record.htmlContent = '<script>injected()</script>';
    record.reportContent = '{"injected":true}';
    writeFileSync(pendingPath, JSON.stringify(record));

    const acceptedSheet = join(acceptDir, 'text-011', 'text-011.png');
    rmSync(acceptedSheet);
    symlinkSync(join(dir, 'text-011.png'), acceptedSheet);
    await expect(runAcceptance(options)).rejects.toThrow(/конфликт выходного пути/i);
    rmSync(acceptedSheet);
    writeFileSync(acceptedSheet, Buffer.from('replaced sheet'));
    await expect(runAcceptance(options)).rejects.toThrow(/файл зафиксированной пачки.*изменён/i);
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(htmlPath)).toBe(false);
    writeFileSync(acceptedSheet, sheet);

    expect(await runAcceptance(options)).toEqual(record.report);
    expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toEqual(record.report);
    const html = readFileSync(htmlPath, 'utf8');
    expect(html).toContain('text-011 — принято');
    expect(html).not.toContain('injected');
    expect(existsSync(pendingPath)).toBe(false);
  }, 60_000);

  it('регрессия: при EIO после .accept-commit настоящий CLI import preview во время сбоя видит пачку, fault не удаляет marker/пачку, а повтор восстанавливает JSON/HTML', async () => {
    const root = makeDir('emoji-postcommit-eio-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const importDuringFaultOut = join(root, 'import-during-fault');
    const importDuringFaultStatus = join(root, 'import-during-fault-status.json');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    const prevHtml = '<!doctype html><html><body>v1-html</body></html>\n';
    const prevReport = '{"version":1,"accepted":[]}\n';
    writeFileSync(htmlPath, prevHtml, { mode: 0o600 });
    writeFileSync(reportPath, prevReport, { mode: 0o600 });
    chmodSync(htmlPath, 0o600);
    chmodSync(reportPath, 0o600);

    // Preload lets `.accept-commit-*` and `index.html` rename succeed, spawns real `emoji-import.ts`
    // preview mid-fault (after marker is observable), and then throws EIO on `reportPath` rename.
    const preload = join(root, 'eio-after-marker.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(reportPath)}) {
    triggered = true;
    const res = spawnSync(
      process.execPath,
      [
        ${JSON.stringify(TSX_CLI)},
        ${JSON.stringify(IMPORT_CLI)},
        '--dir', ${JSON.stringify(acceptDir)},
        '--batch', 'text-011',
        '--out', ${JSON.stringify(importDuringFaultOut)},
      ],
      {
        cwd: ${JSON.stringify(TOOL_REPO_ROOT)},
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      }
    );
    fs.writeFileSync(
      ${JSON.stringify(importDuringFaultStatus)},
      JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr })
    );
    throw Object.assign(new Error('EIO: post-commit report rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const cliArgs = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    const faultRun = spawnSync(
      process.execPath,
      ['--require', preload, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(faultRun.status).toBe(1);
    expect(faultRun.stderr).toContain('EIO');

    // Real CLI import preview executed AFTER `.accept-commit-*` and DURING the fault saw text-011.
    const duringFaultResult = JSON.parse(readFileSync(importDuringFaultStatus, 'utf8')) as {
      status: number;
      stdout: string;
      stderr: string;
    };
    expect(duringFaultResult.status, duringFaultResult.stderr).toBe(0);
    expect(duringFaultResult.stdout).not.toContain('Missing:');
    const duringFaultHtml = readFileSync(join(importDuringFaultOut, 'preview.html'), 'utf8');
    expect(duringFaultHtml).toContain('<td>text-011#1</td>');
    expect(duringFaultHtml).toContain('text-011-1-en.webp');

    // After the fault: commit marker and committed batch dir MUST NOT disappear; prior HTML/JSON stay consistent.
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);
    expect(readFileSync(join(acceptDir, 'text-011', 'text-011.png'))).toEqual(text011RuPng);
    expect(readFileSync(join(acceptDir, 'text-011', 'text-011-en.png'))).toEqual(text011EnPng);
    expect(readFileSync(htmlPath, 'utf8')).toBe(prevHtml);
    expect(readFileSync(reportPath, 'utf8')).toBe(prevReport);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(existsSync(join(root, '.report.json.lock'))).toBe(false);
    expect(existsSync(join(reviewDir, '.acceptance.lock'))).toBe(false);

    // Real CLI import preview after the fault STILL sees text-011.
    const importAfterFault = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-011',
      '--out',
      join(root, 'import-after-fault'),
    ]);
    expect(importAfterFault.status, importAfterFault.stderr).toBe(0);
    expect(importAfterFault.stdout).not.toContain('Missing:');
    expect(readFileSync(join(root, 'import-after-fault', 'preview.html'), 'utf8')).toContain(
      '<td>text-011#1</td>'
    );

    // Retry with the exact same CLI arguments recovers both JSON and HTML reports cleanly.
    const retryOk = runAcceptanceCli(cliArgs);
    expect(retryOk.status, retryOk.stderr).toBe(0);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    const recoveredJson = JSON.parse(readFileSync(reportPath, 'utf8'));
    expect(recoveredJson.accepted).toEqual(['text-011']);
    expect(recoveredJson.copied.sort()).toEqual([
      join(acceptDir, 'text-011', 'text-011-en.png'),
      join(acceptDir, 'text-011', 'text-011.png'),
    ]);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
    expect(existsSync(join(acceptDir, 'text-011', ACCEPT_RUN_MARKER_FILE))).toBe(false);
    expect(readFileSync(join(acceptDir, 'text-011', 'text-011.png'))).toEqual(text011RuPng);

    // Subsequent run refuses re-publishing the already-recovered batch.
    const retryAgain = runAcceptanceCli(cliArgs);
    expect(retryAgain.status).toBe(1);
    expect(retryAgain.stderr).toMatch(/уже есть в --accept-dir/);
  }, 180_000);

  it('регрессия: восстановление работает на путях по умолчанию, отказывает при других входах и не перетирает чужой отчёт', async () => {
    const root = makeDir('emoji-postcommit-guards-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const batch015Png = await sheet3x3([180, 110, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'batch-014.png'), batch014Png);
    writeFileSync(join(attempt, 'batch-015.png'), batch015Png);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Default `--review-dir` (`<dir>/acceptance-review`) and `--report` (`<dir>/acceptance-report.json`)
    // with EIO on HTML (the very first report write after `.accept-commit-*`).
    const defaultHtmlPath = join(attempt, 'acceptance-review', 'index.html');
    const defaultReportPath = join(attempt, 'acceptance-report.json');
    const defaultImportOut = join(root, 'import-default-fault');
    const defaultImportStatus = join(root, 'import-default-status.json');
    const defaultPreload = join(root, 'eio-default-html.cjs');
    writeFileSync(
      defaultPreload,
      `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(defaultHtmlPath)}) {
    triggered = true;
    const res = spawnSync(
      process.execPath,
      [
        ${JSON.stringify(TSX_CLI)},
        ${JSON.stringify(IMPORT_CLI)},
        '--dir', ${JSON.stringify(acceptDir)},
        '--batch', 'text-011',
        '--out', ${JSON.stringify(defaultImportOut)},
      ],
      {
        cwd: ${JSON.stringify(TOOL_REPO_ROOT)},
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      }
    );
    fs.writeFileSync(
      ${JSON.stringify(defaultImportStatus)},
      JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr })
    );
    throw Object.assign(new Error('EIO: default html rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const defaultArgs = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
    ];
    const defaultFault = spawnSync(
      process.execPath,
      ['--require', defaultPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...defaultArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(defaultFault.status).toBe(1);
    expect(defaultFault.stderr).toContain('EIO');

    const defaultDuring = JSON.parse(readFileSync(defaultImportStatus, 'utf8')) as {
      status: number;
      stdout: string;
      stderr: string;
    };
    expect(defaultDuring.status, defaultDuring.stderr).toBe(0);
    expect(defaultDuring.stdout).not.toContain('Missing:');
    expect(existsSync(defaultReportPath)).toBe(false);
    expect(existsSync(defaultHtmlPath)).toBe(false);
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);

    const defaultRetry = runAcceptanceCli(defaultArgs);
    expect(defaultRetry.status, defaultRetry.stderr).toBe(0);
    expect(JSON.parse(readFileSync(defaultReportPath, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(defaultHtmlPath, 'utf8')).toContain('text-011 — принято');

    // 2. Post-commit EIO on batch-015 with shared external report:
    // - Retry with different inputs (`attempt: 2`) must reject the existing batch.
    // - If another run (`batch-014`) meanwhile updates the shared report/HTML, retrying batch-015
    //   with the original inputs MUST NOT clobber `batch-014`'s report/HTML.
    const sharedReviewDir = join(root, 'shared-review');
    const sharedReportPath = join(root, 'shared-report.json');
    fsHooks.onRenameSync = (_from, to) => {
      if (to === sharedReportPath) {
        throw Object.assign(new Error('EIO: shared report failed'), { code: 'EIO' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015],
        batchIds: ['batch-015'],
        attempt: 1,
        acceptDir,
        reviewDir: sharedReviewDir,
        reportPath: sharedReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('EIO');
    fsHooks.onRenameSync = null;

    expect(visibleEntries(acceptDir)).toEqual(['batch-015', 'text-011']);
    expect(existsSync(sharedReportPath)).toBe(false);

    // Different inputs (`attempt: 2`) must not falsely recover batch-015.
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015],
        batchIds: ['batch-015'],
        attempt: 2,
        acceptDir,
        reviewDir: sharedReviewDir,
        reportPath: sharedReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/уже есть в --accept-dir/);

    // Another run (`batch-014`) writes its own report/HTML into the shared paths.
    const foreignRun = await runAcceptance({
      dir: attempt,
      manifest: [batch014, batch015],
      batchIds: ['batch-014'],
      attempt: 1,
      acceptDir,
      reviewDir: sharedReviewDir,
      reportPath: sharedReportPath,
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(foreignRun.accepted).toEqual(['batch-014']);
    const foreignJson = readFileSync(sharedReportPath, 'utf8');
    const foreignHtml = readFileSync(join(sharedReviewDir, 'index.html'), 'utf8');

    // Retrying `batch-015` with its original inputs must refuse to clobber `batch-014`'s report/HTML.
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015],
        batchIds: ['batch-015'],
        attempt: 1,
        acceptDir,
        reviewDir: sharedReviewDir,
        reportPath: sharedReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/уже изменён другим запуском/);

    expect(readFileSync(sharedReportPath, 'utf8')).toBe(foreignJson);
    expect(readFileSync(join(sharedReviewDir, 'index.html'), 'utf8')).toBe(foreignHtml);
    expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014Png);
    expect(readFileSync(join(acceptDir, 'batch-015', 'batch-015.png'))).toEqual(batch015Png);
  }, 180_000);

  it('CLI-регрессия: атомарное восстановление WebP (text-011 RU/EN) после EIO с 7-байтовым префиксом и защита от перезаписи чужих/битых файлов', async () => {
    const root = makeDir('emoji-webp-recovery-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const targetWebp = join(reviewDir, 'text-011-1.webp');
    const targetWebpEn = join(reviewDir, 'text-011-1-en.webp');
    mkdirSync(attempt, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Run 1: commit text-011 RU/EN and inject EIO on report.json rename so recovery record remains.
    const reportEioPreload = join(root, 'report-eio.cjs');
    writeFileSync(
      reportEioPreload,
      `const fs = require('node:fs');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(reportPath)}) {
    triggered = true;
    throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const cliArgs = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    const run1 = spawnSync(
      process.execPath,
      ['--require', reportEioPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(run1.status, run1.stderr).toBe(1);
    expect(run1.stderr).toContain('EIO: report rename failed');
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(htmlPath)).toBe(false);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // Save the expected normalized WebP bytes and remove the preview file to trigger WebP recovery.
    const expectedWebp = readFileSync(targetWebp);
    const expectedWebpEn = readFileSync(targetWebpEn);
    expect((await checkPicture(expectedWebp)).reasons).toEqual([]);
    expect((await checkPicture(expectedWebpEn)).reasons).toEqual([]);
    rmSync(targetWebp);

    // 2. Run 2: during recovery, write a 7-byte prefix to the temp WebP file and fail with EIO.
    const webpPartialEioPreload = join(root, 'webp-partial-eio.cjs');
    writeFileSync(
      webpPartialEioPreload,
      `const fs = require('node:fs');
const path = require('node:path');
const origOpen = fs.openSync;
const origClose = fs.closeSync;
const origWrite = fs.writeFileSync;
const fdPaths = new Map();
let triggered = false;
fs.openSync = function(filePath, flags, mode) {
  const fd = origOpen.apply(this, arguments);
  if (typeof filePath === 'string') fdPaths.set(fd, filePath);
  return fd;
};
fs.closeSync = function(fd) {
  fdPaths.delete(fd);
  return origClose.apply(this, arguments);
};
fs.writeFileSync = function(file, data, options) {
  const target = typeof file === 'string' ? file : typeof file === 'number' ? fdPaths.get(file) : undefined;
  if (!triggered && target && path.basename(target).startsWith('.text-011-1.webp.tmp-')) {
    triggered = true;
    const prefix = Buffer.isBuffer(data) ? data.subarray(0, 7) : Buffer.from(String(data)).subarray(0, 7);
    origWrite.call(this, file, prefix, options);
    throw Object.assign(new Error('EIO: partial webp write'), { code: 'EIO' });
  }
  return origWrite.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const run2 = spawnSync(
      process.execPath,
      ['--require', webpPartialEioPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(run2.status, run2.stderr).toBe(1);
    expect(run2.stderr).toContain('EIO: partial webp write');
    // Atomic temp publication must leave neither a 7-byte target file nor leftover temp files.
    expect(existsSync(targetWebp)).toBe(false);
    expect(readdirSync(reviewDir).filter((n) => n.startsWith('.text-011-1.webp.tmp-'))).toEqual([]);
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(htmlPath)).toBe(false);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // 3. Run 3: retrying after the second failure recovers valid decodable WebP and consistent reports.
    const run3 = runAcceptanceCli(cliArgs);
    expect(run3.status, run3.stderr).toBe(0);
    const recoveredWebp = readFileSync(targetWebp);
    expect(recoveredWebp).toEqual(expectedWebp);
    expect((await checkPicture(recoveredWebp)).reasons).toEqual([]);
    expect(readFileSync(targetWebpEn)).toEqual(expectedWebpEn);
    const recoveredReport = JSON.parse(readFileSync(reportPath, 'utf8')) as AcceptanceReport;
    expect(recoveredReport.accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011-1.webp');
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011-1-en.webp');
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      0
    );

    // 4. Separate run: if a 7-byte prefix or foreign file already exists at the preview path,
    // recovery must fail explicitly without clobbering it and preserve the recovery record.
    const root2 = makeDir('emoji-webp-foreign-guard-cli-');
    const attempt2 = join(root2, 'attempt');
    const acceptDir2 = join(root2, 'accept');
    const reviewDir2 = join(root2, 'review');
    const reportPath2 = join(root2, 'report.json');
    const htmlPath2 = join(reviewDir2, 'index.html');
    const targetWebp2 = join(reviewDir2, 'text-011-1.webp');
    mkdirSync(attempt2, { recursive: true });
    writeFileSync(join(attempt2, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt2, 'text-011-en.png'), text011EnPng);

    const reportEioPreload2 = join(root2, 'report-eio.cjs');
    writeFileSync(
      reportEioPreload2,
      `const fs = require('node:fs');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(reportPath2)}) {
    triggered = true;
    throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );
    const cliArgs2 = [
      '--dir',
      attempt2,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir2,
      '--review-dir',
      reviewDir2,
      '--report',
      reportPath2,
    ];
    const seedFault = spawnSync(
      process.execPath,
      ['--require', reportEioPreload2, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs2],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(seedFault.status, seedFault.stderr).toBe(1);

    // 4a. Pre-existing 7-byte truncated prefix on disk must be rejected, keeping recovery record intact.
    const sevenBytes = expectedWebp.subarray(0, 7);
    writeFileSync(targetWebp2, sevenBytes);
    const rejectTruncated = runAcceptanceCli(cliArgs2);
    expect(rejectTruncated.status).toBe(1);
    expect(rejectTruncated.stderr).toMatch(/не совпадает с ожидаемым/i);
    expect(readFileSync(targetWebp2)).toEqual(sevenBytes);
    expect(existsSync(reportPath2)).toBe(false);
    expect(existsSync(htmlPath2)).toBe(false);
    expect(readdirSync(acceptDir2).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // 4b. Foreign file at preview path must not be overwritten, keeping recovery record intact.
    const foreignBytes = Buffer.from('foreign-preview-payload');
    writeFileSync(targetWebp2, foreignBytes);
    const rejectForeign = runAcceptanceCli(cliArgs2);
    expect(rejectForeign.status).toBe(1);
    expect(rejectForeign.stderr).toMatch(/не совпадает с ожидаемым/i);
    expect(readFileSync(targetWebp2)).toEqual(foreignBytes);
    expect(existsSync(reportPath2)).toBe(false);
    expect(existsSync(htmlPath2)).toBe(false);
    expect(readdirSync(acceptDir2).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // 4c. Removing the foreign/corrupt file allows recovery and real import preview to succeed cleanly.
    rmSync(targetWebp2);
    const recoverFinal = runAcceptanceCli(cliArgs2);
    expect(recoverFinal.status, recoverFinal.stderr).toBe(0);
    expect(readFileSync(targetWebp2)).toEqual(expectedWebp);
    expect((await checkPicture(readFileSync(targetWebp2))).reasons).toEqual([]);
    expect(JSON.parse(readFileSync(reportPath2, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath2, 'utf8')).toContain('text-011 — принято');
    expect(readdirSync(acceptDir2).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      0
    );

    const importOk = runImportCli([
      '--dir',
      acceptDir2,
      '--batch',
      'text-011',
      '--out',
      join(root2, 'import-preview'),
    ]);
    expect(importOk.status, importOk.stderr).toBe(0);
    expect(importOk.stdout).not.toContain('Missing:');
    expect(readFileSync(join(root2, 'import-preview', 'preview.html'), 'utf8')).toContain(
      '<td>text-011#1</td>'
    );
  }, 180_000);
});
