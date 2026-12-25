import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterEach, vi } from 'vitest';
import type { ManifestBatch } from '../../src/lib/services/emoji-batch-import';
import { TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';
import type { OcrRecognizer } from './emoji-acceptance';

// Load the fault hooks before the acceptance runner binds its node:fs imports.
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

export { fsHooks };

const tempDirs: string[] = [];
afterEach(() => {
  fsHooks.onOpenSync = null;
  fsHooks.onWriteFileSync = null;
  fsHooks.onRenameSync = null;
  fsHooks.fdPaths.clear();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

export const visibleEntries = (dir: string) =>
  readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .sort();

export function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export const SIZE = 256;

// RGBA canvas filled from a per-pixel function (x, y) => [r, g, b, a].
export async function canvas(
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

export const inCircle = (x: number, y: number, cx: number, cy: number, radius: number) =>
  (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;

// A coloured object with a transparent field: the shape the normalizer produces.
let objectPng: Promise<Buffer> | undefined;
export async function colouredObject() {
  objectPng ??= canvas(SIZE, SIZE, (x, y) =>
    inCircle(x, y, 128, 128, 90) ? [200, 40, 30, 255] : [0, 0, 0, 0]
  );
  return Buffer.from(await objectPng);
}

export const toWebp = (png: Buffer) => sharp(png).webp({ quality: 82 }).toBuffer();

// Publication tests normalize every cell again on each CLI invocation. Straight edges
// are much cheaper to encode as WebP than curves. Keep the transparent margin,
// distinct colours and 3×3 layout; cache only input PNGs, never normalized results.
const sheets = new Map<string, Promise<Buffer>>();
export async function sheet3x3(colour: [number, number, number]): Promise<Buffer> {
  const key = colour.join(',');
  let png = sheets.get(key);
  if (!png) {
    png = canvas(300, 300, (x, y) =>
      Math.abs((x % 100) - 50) <= 30 && Math.abs((y % 100) - 50) <= 30
        ? [...colour, 255]
        : [0, 0, 0, 0]
    );
    sheets.set(key, png);
  }
  return Buffer.from(await png);
}

// Use real text batch IDs so both CLIs can exercise publication without Apple Vision.
export async function writeTextBatch(
  dir: string,
  batch: string,
  colour: [number, number, number]
): Promise<Buffer> {
  const sheet = await sheet3x3(colour);
  writeFileSync(join(dir, `${batch}.png`), sheet);
  writeFileSync(join(dir, `${batch}-en.png`), sheet);
  return sheet;
}

export const TSX_CLI = resolve(TOOL_REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
export const ACCEPTANCE_CLI = resolve(TOOL_REPO_ROOT, 'scripts/emoji-acceptance.ts');
export const IMPORT_CLI = resolve(TOOL_REPO_ROOT, 'scripts/emoji-import.ts');
const repoManifest = JSON.parse(
  readFileSync(join(TOOL_REPO_ROOT, 'docs/emoji-batches/manifest.json'), 'utf8')
) as ManifestBatch[];
export const batch014 = repoManifest.find((b) => b.batch === 'batch-014')!;
export const batch015 = repoManifest.find((b) => b.batch === 'batch-015')!;
export const text011 = repoManifest.find((b) => b.batch === 'text-011')!;

export function runImportCli(args: string[]) {
  return spawnSync(process.execPath, [TSX_CLI, IMPORT_CLI, ...args], {
    cwd: TOOL_REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
}

export function runAcceptanceCli(args: string[]) {
  return spawnSync(process.execPath, [TSX_CLI, ACCEPTANCE_CLI, ...args], {
    cwd: TOOL_REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
}

export const fakeOkOcr: OcrRecognizer = async (items) =>
  new Map(items.map((item) => [item.ref, []]));
