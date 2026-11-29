// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  buildCatalogInventory,
  effectivePictures,
  formatInventorySummary,
  inventoryExitCode,
  probeHeadPicture,
  type CatalogInventoryDbReader,
} from './catalog-inventory';

type Row = Record<string, unknown>;

function makeDb(data: {
  categories?: Row[];
  products?: Row[];
  variants?: Row[];
  sqlCalls?: string[];
}): CatalogInventoryDbReader {
  const reader: CatalogInventoryDbReader = {
    category: { findMany: async () => (data.categories ?? []) as never },
    product: { findMany: async () => (data.products ?? []) as never },
    productVariant: { findMany: async () => (data.variants ?? []) as never },
  };
  reader.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      ...reader,
      $executeRawUnsafe: async (sql: string) => {
        data.sqlCalls?.push(sql);
      },
    };
    return fn(tx);
  }) as CatalogInventoryDbReader['$transaction'];
  return reader;
}

function headResponse(
  status: number,
  headers: Record<string, string> = {},
  init?: { method?: string }
) {
  return new Response(init?.method === 'HEAD' ? null : null, { status, headers });
}

const IMAGE = 'image/webp';

function fetchByUrl(map: Record<string, () => Response>) {
  return vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    const handler = map[url];
    if (!handler) throw new Error(`Unexpected URL ${url}`);
    return handler();
  }) as unknown as typeof fetch;
}

describe('effectivePictures', () => {
  it('keeps the dictionary entries and only falls back to the legacy English column without one', () => {
    expect(
      effectivePictures({
        imageUrl: 'https://cdn.example/main.webp',
        imageUrlEn: 'https://cdn.example/legacy.webp',
        localizedImages: { en: 'https://cdn.example/en.webp', es: 'https://cdn.example/es.webp' },
      })
    ).toEqual([
      { slot: 'primary', locale: null, url: 'https://cdn.example/main.webp' },
      { slot: 'localized', locale: 'en', url: 'https://cdn.example/en.webp' },
      { slot: 'localized', locale: 'es', url: 'https://cdn.example/es.webp' },
    ]);

    expect(
      effectivePictures({ imageUrl: null, imageUrlEn: 'https://cdn.example/legacy.webp' })
    ).toEqual([{ slot: 'legacyEn', locale: 'en', url: 'https://cdn.example/legacy.webp' }]);
  });
});

describe('probeHeadPicture', () => {
  it('classifies present, deleted, oversize, unknown size and redirects without a GET', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('redirect.webp')) {
        return headResponse(301, { location: 'https://cdn.example/final.webp' });
      }
      if (url.endsWith('final.webp')) {
        return headResponse(200, { 'content-type': IMAGE, 'content-length': '50000' });
      }
      if (url.endsWith('gone.webp')) return headResponse(410);
      if (url.endsWith('missing.webp')) return headResponse(404);
      if (url.endsWith('big.webp')) {
        return headResponse(200, { 'content-type': IMAGE, 'content-length': '120000' });
      }
      if (url.endsWith('unknown.webp')) return headResponse(200, { 'content-type': IMAGE });
      if (url.endsWith('head405.webp')) return headResponse(405);
      if (url.endsWith('html.webp')) {
        return headResponse(200, { 'content-type': 'text/html', 'content-length': '10' });
      }
      return headResponse(500);
    }) as unknown as typeof fetch;

    const options = { fetchImpl, timeoutMs: 1_000, sizeThresholdBytes: 100_000 };
    expect(await probeHeadPicture('https://cdn.example/redirect.webp', options)).toMatchObject({
      kind: 'present',
      redirected: true,
      sizeBytes: 50_000,
    });
    expect(await probeHeadPicture('https://cdn.example/gone.webp', options)).toEqual({
      kind: 'deleted',
      httpStatus: 410,
      redirected: false,
    });
    expect(await probeHeadPicture('https://cdn.example/missing.webp', options)).toMatchObject({
      kind: 'deleted',
      httpStatus: 404,
    });
    expect(await probeHeadPicture('https://cdn.example/big.webp', options)).toMatchObject({
      kind: 'present',
      overLimit: true,
    });
    expect(await probeHeadPicture('https://cdn.example/unknown.webp', options)).toMatchObject({
      kind: 'present',
      sizeUnknown: true,
      sizeBytes: null,
    });
    expect(await probeHeadPicture('https://cdn.example/head405.webp', options)).toMatchObject({
      kind: 'error',
      code: 'HEAD_UNSUPPORTED',
    });
    expect(await probeHeadPicture('https://cdn.example/html.webp', options)).toMatchObject({
      kind: 'error',
      code: 'NOT_IMAGE',
    });
    expect(await probeHeadPicture('https://cdn.example/error.webp', options)).toMatchObject({
      kind: 'error',
      code: 'NON_2XX',
      httpStatus: 500,
    });
    expect(vi.mocked(fetchImpl).mock.calls.every(([, init]) => init?.method === 'HEAD')).toBe(true);
  });

  it('reports a timeout, a network error and a malformed URL as unknown', async () => {
    const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('slow.webp')) throw timeout;
      if (url.endsWith('down.webp')) throw new Error('offline');
      return headResponse(200, { 'content-type': IMAGE });
    }) as unknown as typeof fetch;

    expect(await probeHeadPicture('https://cdn.example/slow.webp', { fetchImpl })).toMatchObject({
      kind: 'error',
      code: 'TIMEOUT',
    });
    expect(await probeHeadPicture('https://cdn.example/down.webp', { fetchImpl })).toMatchObject({
      kind: 'error',
      code: 'NETWORK_ERROR',
    });
    expect(await probeHeadPicture('not a url', { fetchImpl })).toMatchObject({
      kind: 'error',
      code: 'INVALID_URL',
    });
  });

  it('refuses to follow more than five redirects', async () => {
    let hop = 0;
    const fetchImpl = vi.fn(async () => {
      hop++;
      return headResponse(302, { location: `https://cdn.example/hop-${hop}.webp` });
    }) as unknown as typeof fetch;
    expect(await probeHeadPicture('https://cdn.example/start.webp', { fetchImpl })).toMatchObject({
      kind: 'error',
      code: 'TOO_MANY_REDIRECTS',
      redirected: true,
    });
  });
});

describe('buildCatalogInventory', () => {
  const baseData = {
    categories: [
      {
        id: 'cat-1',
        name: 'Овощи',
        nameEn: 'Vegetables',
        emoji: '🥬',
        order: 1,
        isCustom: false,
        imageUrl: 'https://cdn.example/cat.webp',
      },
    ],
    products: [
      {
        id: 'p-1',
        name: 'Морковь',
        nameEn: 'Carrot',
        emoji: '🥕',
        isCustom: true,
        imageUrl: 'https://cdn.example/carrot.webp',
        imageUrlEn: null,
        localizedImages: {
          en: 'https://cdn.example/carrot-en.webp',
          es: 'https://cdn.example/carrot-es.webp',
        },
        categoryId: 'cat-1',
        category: { name: 'Овощи' },
      },
      {
        id: 'p-2',
        name: 'Лук',
        nameEn: 'Onion',
        emoji: '🧅',
        isCustom: false,
        imageUrl: null,
        imageUrlEn: 'https://cdn.example/onion-legacy.webp',
        localizedImages: null,
        categoryId: 'cat-1',
        category: { name: 'Овощи' },
      },
    ],
    variants: [
      {
        id: 'v-1',
        name: 'Морковь мытая',
        nameEn: 'Washed carrot',
        emoji: '🥕',
        imageUrl: null,
        imageUrlEn: null,
        localizedImages: { en: 'https://cdn.example/variant-en.webp' },
        productId: 'p-1',
        product: { name: 'Морковь', category: { name: 'Овощи' } },
      },
    ],
  };

  it('counts every slot, dedupes URLs, keeps ids and writes no URLs', async () => {
    const sqlCalls: string[] = [];
    const db = makeDb({ ...baseData, sqlCalls });
    const fetchImpl = fetchByUrl({
      'https://cdn.example/cat.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '120000' }),
      'https://cdn.example/carrot.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '50000' }),
      'https://cdn.example/carrot-en.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '20000' }),
      'https://cdn.example/carrot-es.webp': () => headResponse(404),
      'https://cdn.example/onion-legacy.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '30000' }),
      'https://cdn.example/variant-en.webp': () => headResponse(200, { 'content-type': IMAGE }),
    });

    const inventory = await buildCatalogInventory(db, {
      fetchImpl,
      generatedAt: '2026-11-29T00:00:00.000Z',
    });

    expect(sqlCalls).toEqual(['SET TRANSACTION READ ONLY']);
    expect(inventory.counts).toMatchObject({
      categories: 1,
      products: 2,
      variants: 1,
      records: 4,
      pictureSlots: 6,
      primarySlots: 2,
      localizedSlots: 3,
      localizedByLocale: { en: 2, es: 1 },
      checkedUrls: 6,
      okSlots: 5,
      deletedSlots: 1,
      deletedRecords: 1,
      overLimitSlots: 1,
      overLimitRecords: 1,
      unknownSizeSlots: 1,
      unknownSizeRecords: 1,
      redirectedSlots: 0,
      errorSlots: 0,
      unknownSlots: 0,
      recordsWithoutPicture: 0,
      productsWithoutPicture: 0,
    });
    expect(inventoryExitCode(inventory.counts)).toBe(0);
    expect(inventory.categories[0]!.products[0]!.id).toBe('p-1');
    expect(inventory.categories[0]!.products[0]!.variants[0]!.id).toBe('v-1');

    const json = JSON.stringify(inventory);
    expect(json).not.toContain('https://');
    expect(json).not.toContain('.webp');
    expect(formatInventorySummary(inventory.counts).join('\n')).not.toContain('https://');
  });

  it('probes one shared URL once and counts it on every record', async () => {
    const shared = 'https://cdn.example/shared.webp';
    const db = makeDb({
      categories: [
        {
          id: 'c',
          name: 'C',
          nameEn: 'C',
          emoji: '📦',
          order: 1,
          isCustom: false,
          imageUrl: null,
        },
      ],
      products: [
        {
          id: 'a',
          name: 'A',
          nameEn: 'A',
          emoji: '🅰️',
          isCustom: false,
          imageUrl: shared,
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'c',
          category: { name: 'C' },
        },
        {
          id: 'b',
          name: 'B',
          nameEn: 'B',
          emoji: '🅱️',
          isCustom: false,
          imageUrl: shared,
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'c',
          category: { name: 'C' },
        },
      ],
      variants: [],
    });
    const fetchImpl = fetchByUrl({
      [shared]: () => headResponse(200, { 'content-type': IMAGE, 'content-length': '1000' }),
    });

    const inventory = await buildCatalogInventory(db, { fetchImpl });
    expect(inventory.counts.checkedUrls).toBe(1);
    expect(inventory.counts.pictureSlots).toBe(2);
    expect(inventory.counts.okSlots).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fails closed with exit code 1 when any slot cannot be classified', async () => {
    const db = makeDb({
      categories: [
        {
          id: 'c',
          name: 'C',
          nameEn: 'C',
          emoji: '📦',
          order: 1,
          isCustom: false,
          imageUrl: null,
        },
      ],
      products: [
        {
          id: 'p',
          name: 'Товар',
          nameEn: 'Item',
          emoji: '📦',
          isCustom: false,
          imageUrl: 'https://cdn.example/broken.webp',
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'c',
          category: { name: 'C' },
        },
      ],
      variants: [],
    });
    const fetchImpl = fetchByUrl({
      'https://cdn.example/broken.webp': () => headResponse(503),
    });

    const inventory = await buildCatalogInventory(db, { fetchImpl });
    expect(inventory.counts.errorSlots).toBe(1);
    expect(inventory.counts.errorRecords).toBe(1);
    expect(inventory.counts.unknownSlots).toBe(1);
    expect(inventoryExitCode(inventory.counts)).toBe(1);
  });

  it('treats a picture of exactly the threshold as allowed and one byte more as oversize', async () => {
    const fetchImpl = fetchByUrl({
      'https://cdn.example/at-limit.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '100000' }),
      'https://cdn.example/over-limit.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '100001' }),
    });
    const options = { fetchImpl, timeoutMs: 1_000, sizeThresholdBytes: 100_000 };

    expect(await probeHeadPicture('https://cdn.example/at-limit.webp', options)).toMatchObject({
      kind: 'present',
      sizeBytes: 100_000,
      overLimit: false,
    });
    expect(await probeHeadPicture('https://cdn.example/over-limit.webp', options)).toMatchObject({
      kind: 'present',
      sizeBytes: 100_001,
      overLimit: true,
    });
  });
});

describe('buildCatalogInventory on a failed read (AGE-1465)', () => {
  it('fails with DATABASE_READ_FAILED, without the driver message and without any HEAD request', async () => {
    const db = {
      category: { findMany: vi.fn(async () => []) },
      product: {
        findMany: vi.fn(async () => {
          throw new Error('connect ECONNREFUSED postgres://reader:secret@db.example/clickmoji');
        }),
      },
      productVariant: { findMany: vi.fn(async () => []) },
    };
    const fetchImpl = vi.fn();

    const error = await buildCatalogInventory(db as unknown as CatalogInventoryDbReader, {
      fetchImpl,
    }).then(
      () => null,
      (caught: unknown) => caught
    );

    expect(error).toMatchObject({ name: 'SafeOperationalError', code: 'DATABASE_READ_FAILED' });
    expect((error as Error).message).toBe('Failed to read catalogue inventory');
    expect((error as Error).message).not.toContain('secret');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
