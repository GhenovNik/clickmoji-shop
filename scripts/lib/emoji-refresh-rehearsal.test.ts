// @vitest-environment node
// Offline rehearsal of the import for the refresh and the US batches (AGE-1465): synthetic sheets,
// an in-memory catalogue and library that implement only what the import calls, and a fake upload.
// Nothing here reaches a database, UploadThing or a model.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma } from '@prisma/client';
import sharp from 'sharp';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { productImageUrl } from '../../src/lib/product-image';
import {
  applyCell,
  findBatchFiles,
  loadCatalogIndex,
  planProduct,
  readBatchImages,
  storedPictures,
  type CellPlan,
  type ManifestBatch,
  type ManifestCell,
} from '../../src/lib/services/emoji-batch-import';

// Rehearse all 54 real encodes without spending time on production compression effort.
// Override only this pipeline, never Sharp's shared prototype.
vi.mock('sharp', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof sharp }>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      apply(target, thisArg, args) {
        const image: ReturnType<typeof sharp> = Reflect.apply(target, thisArg, args);
        const webp = image.webp.bind(image);
        image.webp = (options) => webp({ ...options, effort: 0 });
        return image;
      },
    }),
  };
});

const DOCS = fileURLToPath(new URL('../../docs/emoji-batches/', import.meta.url));
const readJson = (name: string) => JSON.parse(readFileSync(`${DOCS}${name}`, 'utf8')) as unknown;

const dir = mkdtempSync(join(tmpdir(), 'emoji-refresh-rehearsal-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A synthetic 3 × 3 sheet: nine coloured discs. `shade` tells the Russian and English sheets apart.
async function sheet(shade: number) {
  const discs = Array.from({ length: 9 }, (_, i) => {
    const cx = (i % 3) * 256 + 128;
    const cy = Math.floor(i / 3) * 256 + 128;
    const hue = (i * 37 + shade * 90) % 360;
    return `<circle cx="${cx}" cy="${cy}" r="90" fill="hsl(${hue} 70% 50%)"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768"><rect width="768" height="768" fill="#fff"/>${discs}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function writeSheets() {
  const files: Record<string, Buffer> = {
    'batch-101.png': await sheet(0),
    'text-101.png': await sheet(1),
    'text-101-en.png': await sheet(2),
    'batch-015.png': await sheet(3),
    'text-010.png': await sheet(4),
    'text-010-en.png': await sheet(5),
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
}

// The in-memory catalogue: the dated snapshot's products, each with an old picture where the snapshot
// says it has one, and a stored Russian and English dictionary entry on the first refresh product.
type Row = Record<string, unknown> & { id: string };
type LibRow = Record<string, unknown> & { sourceRef: string };

function fakeBackend(seed: { categories: Row[]; products: Row[] }) {
  const products = seed.products.map((row) => ({ ...row }));
  const categories = seed.categories.map((row) => ({ ...row }));
  const library: LibRow[] = [];
  // Prisma.DbNull and an absent value are both the database's NULL.
  const norm = (value: unknown) =>
    value === null || value === undefined || value === Prisma.DbNull ? null : value;
  const matches = (row: Row, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, condition]) => {
      // A `where.OR` list holds when one of its clauses holds, as the database evaluates it.
      if (key === 'OR') {
        return (condition as Record<string, unknown>[]).some((clause) => matches(row, clause));
      }
      if (condition && typeof condition === 'object' && 'equals' in condition) {
        return JSON.stringify(norm(row[key])) === JSON.stringify(norm(condition.equals));
      }
      if (condition && typeof condition === 'object' && 'in' in condition) {
        return (condition.in as unknown[]).includes(row[key]);
      }
      if (key === 'isGlobal') return row[key] === condition;
      return row[key] === condition;
    });
  const pick = (row: Record<string, unknown>, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key] ?? null]))
      : { ...row };

  return {
    products,
    library,
    emojiLibraryItem: {
      findUnique: async ({ where }: { where: { sourceRef: string } }) => {
        const row = library.find((r) => r.sourceRef === where.sourceRef);
        return row ? { ...row } : null;
      },
      findMany: async ({
        where,
        select,
      }: {
        where: { sourceRef: { in: string[] } };
        select: Record<string, boolean>;
      }) =>
        library.filter((r) => where.sourceRef.in.includes(r.sourceRef)).map((r) => pick(r, select)),
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { sourceRef: string };
        create: LibRow;
        update: Partial<LibRow>;
      }) => {
        const row = library.find((r) => r.sourceRef === where.sourceRef);
        if (row) Object.assign(row, update);
        else library.push({ ...create, id: `lib-${library.length + 1}` } as LibRow);
        return {};
      },
      create: async ({ data }: { data: LibRow }) => {
        library.push({ ...data, id: `lib-${library.length + 1}` } as LibRow);
        return {};
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const row = library.find((r) => r.id === where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    product: {
      findMany: async ({
        where,
        select,
      }: {
        where?: Record<string, unknown>;
        select?: Record<string, boolean>;
      }) => products.filter((p) => matches(p, where ?? {})).map((p) => pick(p, select)),
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => {
        const row = products.find((p) => p.id === where.id);
        return row ? pick(row, select) : null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = products.find((p) => p.id === where.id);
        if (!row) throw new Error('no such product');
        Object.assign(row, data);
        return {};
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown> & { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = products.find((p) => p.id === where.id);
        if (!row || !matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const category = categories.find((c) => c.id === data.categoryId);
        products.push({
          id: `new-${products.length + 1}`,
          category: { name: category?.name },
          // The default of the column, as the database fills it.
          familyId: null,
          ...data,
        } as Row);
        return {};
      },
    },
    productVariant: { findMany: async () => [] },
    category: {
      findMany: async ({ select }: { select?: Record<string, boolean> } = {}) =>
        categories.map((c) => pick(c, select)),
    },
  };
}

type Backend = ReturnType<typeof fakeBackend>;

const manifest = readJson('manifest.json') as (ManifestBatch & { batch: string })[];

// Builds the in-memory catalogue from the dated snapshot: one category per snapshot category.
function seedFromSnapshot() {
  const snapshot = readJson('catalog-snapshot-2026-11-25.json') as {
    categories: {
      name: string;
      products: { name: string; nameEn: string; hasImage?: boolean }[];
    }[];
  };
  const categories: Row[] = [];
  const products: Row[] = [];
  snapshot.categories.forEach((category, ci) => {
    const categoryId = `cat-${ci + 1}`;
    categories.push({
      id: categoryId,
      name: category.name,
      emoji: '🥦',
      imageUrl: null,
      isCustom: false,
      order: ci,
    });
    category.products.forEach((product, pi) => {
      const id = `prod-${ci + 1}-${pi + 1}`;
      products.push({
        id,
        name: product.name,
        nameEn: product.nameEn,
        emoji: '🥦',
        categoryId,
        category: { name: category.name },
        isGlobal: true,
        isCustom: true,
        familyId: null,
        imageUrl: product.hasImage ? `https://old.example/${id}.webp` : null,
        imageUrlEn: null,
        localizedImages: null,
      });
    });
  });
  return { categories, products };
}

// The cells the rehearsal runs: one refresh text-free batch, one refresh text batch, one US text-free
// batch and one US text batch. Each is nine cells, with RU and EN where the batch is a text batch.
const BATCHES = ['batch-101', 'text-101', 'batch-015', 'text-010'];

// The normalized pictures of each batch, read once: a re-run reads the same sheets again in production,
// and the rehearsal checks the database logic, not the decoding.
const imageCache = new Map<string, Awaited<ReturnType<typeof readBatchImages>>>();
async function imagesOf(id: string) {
  const cached = imageCache.get(id);
  if (cached) return cached;
  const batch = manifest.find((b) => b.batch === id)!;
  const images = await readBatchImages(batch, findBatchFiles(dir, id), (path) =>
    readFileSync(path)
  );
  imageCache.set(id, images);
  return images;
}

async function runPass(backend: Backend, uploads: string[]) {
  const index = await loadCatalogIndex(backend as never);
  const results: {
    ref: string;
    product: string;
    changed: boolean;
    uploaded: number;
    name: string;
  }[] = [];
  for (const id of BATCHES) {
    const batch = manifest.find((b) => b.batch === id)!;
    const images = await imagesOf(id);
    const refs = batch.cells.map((c) => `${id}#${c.cell}`);
    const storedNow = await storedPictures(backend as never, refs);
    for (const cell of batch.cells as ManifestCell[]) {
      const ref = `${id}#${cell.cell}`;
      const picture = images.get(cell.cell)!;
      const product = planProduct(cell, index);
      const owner = storedNow.get(ref);
      const plan: CellPlan = {
        ref,
        batch: id,
        batchKind: batch.kind ?? 'universal',
        cell,
        images: picture,
        stored: { ru: owner?.imageUrl, en: storedNow.get(`${ref}:en`)?.imageUrl },
        product,
      };
      const result = await applyCell(backend as never, plan, async (_image, name) => {
        const url = `https://fake-uts.test/${uploads.length + 1}-${encodeURIComponent(name)}.webp`;
        uploads.push(url);
        return url;
      });
      results.push({
        ref,
        product: result.product,
        changed: result.changed,
        uploaded: result.uploaded,
        name: cell.name,
      });
    }
  }
  return results;
}

describe('offline rehearsal of the refresh and US import (AGE-1465)', { timeout: 120_000 }, () => {
  it('writes every cell once, re-runs as a no-op, and shows the new picture to Russian and English users', async () => {
    await writeSheets();
    const seed = seedFromSnapshot();
    const backend: Backend = fakeBackend(seed);

    // A stored Russian and English dictionary entry on the first refresh product (the update case).
    const avocado = backend.products.find((p) => p.name === 'Авокадо')!;
    avocado.localizedImages = {
      ru: 'https://old.example/ru.webp',
      en: 'https://old.example/en.webp',
    };
    avocado.imageUrl = 'https://old.example/main.webp';
    avocado.imageUrlEn = 'https://old.example/en.webp';

    const uploads: string[] = [];
    const first = await runPass(backend, uploads);
    const second = await runPass(backend, []);

    // Create and update cells: the update cells link an existing product, the US cells create one.
    const byBatch = (prefix: string) => first.filter((r) => r.ref.startsWith(prefix));
    expect(byBatch('batch-101#').every((r) => r.product === 'linked')).toBe(true);
    expect(byBatch('text-101#').every((r) => r.product === 'linked')).toBe(true);
    expect(byBatch('batch-015#').every((r) => r.product === 'created')).toBe(true);
    expect(byBatch('text-010#').every((r) => r.product === 'created')).toBe(true);
    // Uploads: one per text-free cell, two per text cell (RU and EN).
    expect(first.reduce((n, r) => n + r.uploaded, 0)).toBe(9 + 18 + 9 + 18);

    // Second pass: the catalogue and the library already hold every picture: nothing is uploaded or
    // written, and every existing product is linked, never created a second time.
    expect(second.every((r) => r.changed === false)).toBe(true);
    expect(second.reduce((n, r) => n + r.uploaded, 0)).toBe(0);
    expect(second.map((r) => r.product).every((p) => p === 'linked' || p === 'created')).toBe(true);
    expect(second.filter((r) => r.product === 'created')).toEqual([]);
    expect(backend.products.filter((p) => p.name === 'Авокадо')).toHaveLength(1);

    // The picture a user sees: Russian and English read the same main picture for text-free Avocado.
    const shown = (name: string, locale: string) => {
      const p = backend.products.find((row) => row.name === name)!;
      return productImageUrl(
        {
          imageUrl: p.imageUrl as string | null,
          localizedImages: p.localizedImages,
          imageTextLocale: null,
        },
        locale
      );
    };
    const avocadoNew = avocado.imageUrl as string;
    expect(avocadoNew).toMatch(/^https:\/\/fake-uts\.test\//);
    expect(shown('Авокадо', 'ru')).toBe(avocadoNew);
    expect(shown('Авокадо', 'en')).toBe(avocadoNew);
    expect(shown('Авокадо', 'ru')).not.toBe('https://old.example/ru.webp');

    // A text product: Russian shows the Russian sheet, English the English one.
    const yogurt = backend.products.find((p) => p.name === 'Греческий йогурт')!;
    expect(shown('Греческий йогурт', 'ru')).toBe(yogurt.imageUrl);
    expect(shown('Греческий йогурт', 'en')).not.toBe(yogurt.imageUrl);
    expect(shown('Греческий йогурт', 'en')).toMatch(/^https:\/\/fake-uts\.test\//);
  });

  it('stores every normalized picture as a 256 px WebP', async () => {
    await writeSheets();
    const images = await imagesOf('text-101');
    for (const picture of images.values()) {
      for (const buffer of [picture.ru, picture.en].filter(Boolean) as Buffer[]) {
        const meta = await sharp(buffer).metadata();
        expect(meta.format).toBe('webp');
        expect(meta.width).toBe(256);
        expect(meta.height).toBe(256);
      }
    }
    expect([...images.values()].every((p) => p.en !== undefined)).toBe(true);
  });
});
