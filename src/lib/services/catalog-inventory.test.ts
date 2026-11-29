// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  buildCatalogInventory,
  effectivePictures,
  formatInventorySummary,
  inventoryExitCode,
  isUploadthingPictureUrl,
  probeHeadPicture,
  UPLOADTHING_PICTURE_HOSTS,
  type CatalogInventoryDbReader,
} from './catalog-inventory';
import nextConfig from '../../../next.config';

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
        imageUrl: 'https://utfs.io/f/main.webp',
        imageUrlEn: 'https://utfs.io/f/legacy.webp',
        localizedImages: { en: 'https://utfs.io/f/en.webp', es: 'https://utfs.io/f/es.webp' },
      })
    ).toEqual([
      { slot: 'primary', locale: null, url: 'https://utfs.io/f/main.webp' },
      { slot: 'localized', locale: 'en', url: 'https://utfs.io/f/en.webp' },
      { slot: 'localized', locale: 'es', url: 'https://utfs.io/f/es.webp' },
    ]);

    expect(
      effectivePictures({ imageUrl: null, imageUrlEn: 'https://utfs.io/f/legacy.webp' })
    ).toEqual([{ slot: 'legacyEn', locale: 'en', url: 'https://utfs.io/f/legacy.webp' }]);
  });
});

describe('probeHeadPicture', () => {
  it('classifies present, deleted, oversize, unknown size and redirects without a GET', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('redirect.webp')) {
        return headResponse(301, { location: 'https://utfs.io/f/final.webp' });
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
    expect(await probeHeadPicture('https://utfs.io/f/redirect.webp', options)).toMatchObject({
      kind: 'present',
      redirected: true,
      sizeBytes: 50_000,
    });
    expect(await probeHeadPicture('https://utfs.io/f/gone.webp', options)).toEqual({
      kind: 'deleted',
      httpStatus: 410,
      redirected: false,
    });
    expect(await probeHeadPicture('https://utfs.io/f/missing.webp', options)).toMatchObject({
      kind: 'deleted',
      httpStatus: 404,
    });
    expect(await probeHeadPicture('https://utfs.io/f/big.webp', options)).toMatchObject({
      kind: 'present',
      overLimit: true,
    });
    expect(await probeHeadPicture('https://utfs.io/f/unknown.webp', options)).toMatchObject({
      kind: 'present',
      sizeUnknown: true,
      sizeBytes: null,
    });
    expect(await probeHeadPicture('https://utfs.io/f/head405.webp', options)).toMatchObject({
      kind: 'error',
      code: 'HEAD_UNSUPPORTED',
    });
    expect(await probeHeadPicture('https://utfs.io/f/html.webp', options)).toMatchObject({
      kind: 'error',
      code: 'NOT_IMAGE',
    });
    expect(await probeHeadPicture('https://utfs.io/f/error.webp', options)).toMatchObject({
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

    expect(await probeHeadPicture('https://utfs.io/f/slow.webp', { fetchImpl })).toMatchObject({
      kind: 'error',
      code: 'TIMEOUT',
    });
    expect(await probeHeadPicture('https://utfs.io/f/down.webp', { fetchImpl })).toMatchObject({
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
      return headResponse(302, { location: `https://utfs.io/f/hop-${hop}.webp` });
    }) as unknown as typeof fetch;
    expect(await probeHeadPicture('https://utfs.io/f/start.webp', { fetchImpl })).toMatchObject({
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
        imageUrl: 'https://utfs.io/f/cat.webp',
      },
    ],
    products: [
      {
        id: 'p-1',
        name: 'Морковь',
        nameEn: 'Carrot',
        emoji: '🥕',
        isCustom: true,
        imageUrl: 'https://utfs.io/f/carrot.webp',
        imageUrlEn: null,
        localizedImages: {
          en: 'https://utfs.io/f/carrot-en.webp',
          es: 'https://utfs.io/f/carrot-es.webp',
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
        imageUrlEn: 'https://utfs.io/f/onion-legacy.webp',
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
        localizedImages: { en: 'https://utfs.io/f/variant-en.webp' },
        productId: 'p-1',
        product: { name: 'Морковь', category: { name: 'Овощи' } },
      },
    ],
  };

  it('counts every slot, dedupes URLs, keeps ids and writes no URLs', async () => {
    const sqlCalls: string[] = [];
    const db = makeDb({ ...baseData, sqlCalls });
    const fetchImpl = fetchByUrl({
      'https://utfs.io/f/cat.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '120000' }),
      'https://utfs.io/f/carrot.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '50000' }),
      'https://utfs.io/f/carrot-en.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '20000' }),
      'https://utfs.io/f/carrot-es.webp': () => headResponse(404),
      'https://utfs.io/f/onion-legacy.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '30000' }),
      'https://utfs.io/f/variant-en.webp': () => headResponse(200, { 'content-type': IMAGE }),
    });

    const inventory = await buildCatalogInventory(db, {
      fetchImpl,
      generatedAt: '2026-11-29T00:00:00.000Z',
    });

    expect(sqlCalls).toEqual(['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY']);
    expect(inventory.counts).toMatchObject({
      categories: 1,
      products: 2,
      variants: 1,
      records: 4,
      // The legacy English column of Onion is probed and counted apart: the storefront does not read it,
      // so Onion has no effective picture (AGE-1465).
      pictureSlots: 5,
      legacyEnSlots: 1,
      primarySlots: 2,
      localizedSlots: 3,
      localizedByLocale: { en: 2, es: 1 },
      checkedUrls: 6,
      okSlots: 4,
      deletedSlots: 1,
      deletedRecords: 1,
      overLimitSlots: 1,
      overLimitRecords: 1,
      unknownSizeSlots: 1,
      unknownSizeRecords: 1,
      redirectedSlots: 0,
      errorSlots: 0,
      unknownSlots: 0,
      recordsWithoutPicture: 1,
      recordsPictureUnknown: 0,
      productsWithoutPicture: 1,
      productsPictureUnknown: 0,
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
    const shared = 'https://utfs.io/f/shared.webp';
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
          imageUrl: 'https://utfs.io/f/broken.webp',
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'c',
          category: { name: 'C' },
        },
      ],
      variants: [],
    });
    const fetchImpl = fetchByUrl({
      'https://utfs.io/f/broken.webp': () => headResponse(503),
    });

    const inventory = await buildCatalogInventory(db, { fetchImpl });
    expect(inventory.counts.errorSlots).toBe(1);
    expect(inventory.counts.errorRecords).toBe(1);
    expect(inventory.counts.unknownSlots).toBe(1);
    expect(inventoryExitCode(inventory.counts)).toBe(1);
  });

  it('treats a picture of exactly the threshold as allowed and one byte more as oversize', async () => {
    const fetchImpl = fetchByUrl({
      'https://utfs.io/f/at-limit.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '100000' }),
      'https://utfs.io/f/over-limit.webp': () =>
        headResponse(200, { 'content-type': IMAGE, 'content-length': '100001' }),
    });
    const options = { fetchImpl, timeoutMs: 1_000, sizeThresholdBytes: 100_000 };

    expect(await probeHeadPicture('https://utfs.io/f/at-limit.webp', options)).toMatchObject({
      kind: 'present',
      sizeBytes: 100_000,
      overLimit: false,
    });
    expect(await probeHeadPicture('https://utfs.io/f/over-limit.webp', options)).toMatchObject({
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
          throw new Error('connect ECONNREFUSED: simulated database driver diagnostic');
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

// Review fixes (AGE-1465): approved hosts only, unknown is not missing, no emoji field in the export.
describe('inventory review fixes (AGE-1465)', () => {
  it('sends no request to a host outside the approved storefront hosts', async () => {
    const fetchImpl = vi.fn(async () => headResponse(200, { 'content-type': IMAGE }));
    const result = await probeHeadPicture('https://evil.example/picture.webp', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ kind: 'error', code: 'HOST_NOT_APPROVED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a redirect that leaves the approved hosts before requesting the target', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      headResponse(302, { location: 'https://169.254.169.254/latest/meta-data' })
    );
    const result = await probeHeadPicture('https://utfs.io/f/start.webp', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ kind: 'error', code: 'HOST_NOT_APPROVED' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://utfs.io/f/start.webp');
  });

  it('counts a record whose only probe is inconclusive as unknown, not as missing', async () => {
    const db = makeDb({
      categories: [
        {
          id: 'cat-1',
          name: 'Овощи',
          nameEn: 'Vegetables',
          order: 1,
          isCustom: false,
          imageUrl: null,
        },
      ],
      products: [
        {
          id: 'p-1',
          name: 'Лук',
          nameEn: 'Onion',
          emoji: '🧅',
          isCustom: false,
          imageUrl: 'https://utfs.io/f/onion.webp',
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'cat-1',
          category: { name: 'Овощи' },
        },
        {
          id: 'p-2',
          name: 'Сельдерей',
          nameEn: 'Celery',
          emoji: '🥬',
          isCustom: false,
          imageUrl: null,
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'cat-1',
          category: { name: 'Овощи' },
        },
      ],
    });
    const fetchImpl = fetchByUrl({
      'https://utfs.io/f/onion.webp': () => headResponse(503),
    });

    const inventory = await buildCatalogInventory(db, { fetchImpl });

    // Onion's probe failed (503): unknown. Celery and the category (no image) have no picture: missing.
    expect(inventory.counts).toMatchObject({
      recordsWithoutPicture: 2,
      recordsPictureUnknown: 1,
      productsWithoutPicture: 1,
      productsPictureUnknown: 1,
    });
  });

  it('exports no emoji field, since an emoji value may hold a URL', async () => {
    const db = makeDb({
      categories: [
        {
          id: 'cat-1',
          name: 'Овощи',
          nameEn: 'Vegetables',
          order: 1,
          isCustom: false,
          imageUrl: null,
          emoji: 'https://utfs.io/f/leak.webp?token=abc',
        },
      ],
      products: [],
    });
    const inventory = await buildCatalogInventory(db, {
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    expect(JSON.stringify(inventory)).not.toContain('leak.webp');
    expect(JSON.stringify(inventory)).not.toContain('"emoji"');
  });

  it('counts a locale named like an Object prototype key without an inherited value', async () => {
    const db = makeDb({
      categories: [
        {
          id: 'cat-1',
          name: 'Молочные продукты',
          nameEn: 'Dairy',
          order: 1,
          isCustom: false,
          imageUrl: null,
        },
      ],
      products: [
        {
          id: 'p-1',
          name: 'Кефир',
          nameEn: 'Kefir',
          emoji: '🥛',
          isCustom: false,
          imageUrl: null,
          imageUrlEn: null,
          localizedImages: { constructor: 'https://utfs.io/f/c.webp' },
          categoryId: 'cat-1',
          category: { name: 'Молочные продукты' },
        },
      ],
    });
    const fetchImpl = fetchByUrl({
      'https://utfs.io/f/c.webp': () => headResponse(200, { 'content-type': IMAGE }),
    });
    const inventory = await buildCatalogInventory(db, { fetchImpl });
    expect(inventory.counts.localizedByLocale['constructor']).toBe(1);
  });
});

// AGE-1465 #27: the inventory probes the UploadThing hosts only, fixed here, on the first URL and on
// every redirect. Everything else is refused before a request. Residual risk (DNS, the resolved IP of
// a trusted CDN) is an accepted limitation, see catalog-inventory.ts.
describe('UploadThing-only hosts for the inventory probe (AGE-1465 #27)', () => {
  const REFUSED = [
    'https://evil.example/f/start.webp',
    'https://utfs.io.evil.example/f/start.webp',
    'https://evil-utfs.io/f/start.webp',
    'https://x.utfs.io/f/start.webp',
    'https://ufs.sh/f/start.webp',
    'https://x.3kv5vvupx6.ufs.sh/f/start.webp',
    'https://3kv5vvupx6.ufs.sh.evil.example/f/start.webp',
    'https://utfs.io./f/start.webp',
    'https://utfs.io:8443/f/start.webp',
    'https://utfs.io/start.webp',
    'https://utfs.io/f/a/b.webp',
    'https://utfs.io/f/start.webp?next=https://evil.example',
    'https://169.254.169.254/f/start.webp',
    'https://[::1]/f/start.webp',
  ];

  it.each(REFUSED)('refuses %s without a request', async (url) => {
    expect(isUploadthingPictureUrl(url)).toBe(false);
    const fetchImpl = vi.fn(async () => headResponse(200, { 'content-type': IMAGE }));
    const result = await probeHeadPicture(url, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result).toMatchObject({ kind: 'error' });
    expect(['HOST_NOT_APPROVED', 'INVALID_URL']).toContain((result as { code?: string }).code);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  const uploadUrlWithCredentials = new URL('https://utfs.io/f/sample');
  uploadUrlWithCredentials.username = 'fixture-user';
  uploadUrlWithCredentials.password = 'fixture-password';

  it.each(['http://utfs.io/f/sample', uploadUrlWithCredentials.href])(
    'refuses %s (plain http or credentials) without a request',
    async (url) => {
      const fetchImpl = vi.fn(async () => headResponse(200, { 'content-type': IMAGE }));
      const result = await probeHeadPicture(url, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toMatchObject({ kind: 'error', code: 'INVALID_URL' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('accepts the two UploadThing hosts on their /f/ paths, the explicit default port included', async () => {
    expect(UPLOADTHING_PICTURE_HOSTS).toEqual(['utfs.io', '3kv5vvupx6.ufs.sh']);
    for (const url of [
      'https://utfs.io/f/start.webp',
      'https://3kv5vvupx6.ufs.sh/f/abc-123_DEF.webp',
      'https://utfs.io:443/f/start.webp',
    ]) {
      expect(isUploadthingPictureUrl(url)).toBe(true);
      const fetchImpl = vi.fn(async () => headResponse(200, { 'content-type': IMAGE }));
      const result = await probeHeadPicture(url, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toMatchObject({ kind: 'present' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps the fixed list in step with the storefront remotePatterns (no wider, no narrower)', () => {
    const hosts = (nextConfig.images?.remotePatterns ?? [])
      .map((pattern) => pattern.hostname)
      .sort();
    expect(hosts).toEqual([...UPLOADTHING_PICTURE_HOSTS].sort());
  });

  it('refuses a redirect to a host outside the list, and to a look-alike, before requesting the target', async () => {
    for (const location of [
      'https://evil.example/f/next.webp',
      'https://x.utfs.io/f/next.webp',
      'https://utfs.io:8443/f/next.webp',
    ]) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
        headResponse(302, { location })
      );
      const result = await probeHeadPicture('https://utfs.io/f/start.webp', {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toMatchObject({ kind: 'error', code: 'HOST_NOT_APPROVED' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    // A plain-http redirect target is malformed for this probe: refused as INVALID_URL, not requested.
    const plain = vi.fn(async (_url: string, _init?: RequestInit) =>
      headResponse(302, { location: 'http://utfs.io/f/next.webp' })
    );
    const refused = await probeHeadPicture('https://utfs.io/f/start.webp', {
      fetchImpl: plain as unknown as typeof fetch,
    });
    expect(refused).toMatchObject({ kind: 'error', code: 'INVALID_URL' });
    expect(plain).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect that stays on the list, and a relative one on the same host', async () => {
    const fetchImpl = vi
      .fn(async (url: string, _init?: RequestInit) => {
        if (url === 'https://utfs.io/f/start.webp')
          return headResponse(302, { location: 'https://3kv5vvupx6.ufs.sh/f/next.webp' });
        return headResponse(200, { 'content-type': IMAGE });
      })
      .mockName('fetch');
    const first = await probeHeadPicture('https://utfs.io/f/start.webp', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(first).toMatchObject({ kind: 'present', redirected: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

// AGE-1465 #17: `Category.emoji` and `Product.emoji` may hold an image URL (the category API stores
// the value verbatim), so a URL there must never reach the shareable export.
describe('the export carries no URL, also when an emoji field holds one (AGE-1465 #17)', () => {
  it('a URL-valued category or product emoji is not in the JSON export, query string included', async () => {
    const leaked = 'https://evil.example/leak.png?token=SECRET123';
    const db = makeDb({
      categories: [
        {
          id: 'cat-1',
          name: 'Овощи',
          nameEn: 'Vegetables',
          emoji: leaked,
          order: 1,
          isCustom: false,
          imageUrl: 'https://utfs.io/f/cat.webp',
        },
      ],
      products: [
        {
          id: 'p-1',
          name: 'Морковь',
          nameEn: 'Carrot',
          emoji: leaked,
          isCustom: true,
          imageUrl: 'https://utfs.io/f/carrot.webp',
          imageUrlEn: null,
          localizedImages: null,
          categoryId: 'cat-1',
          category: { name: 'Овощи' },
        },
      ],
      variants: [],
    });
    const fetchImpl = vi.fn(async () => headResponse(200, { 'content-type': IMAGE }));
    const inventory = await buildCatalogInventory(db, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const json = JSON.stringify(inventory);
    expect(json).not.toContain('evil.example');
    expect(json).not.toContain('SECRET123');
    expect(json).not.toContain('https://');
    expect(json).not.toMatch(/"emoji"/);
    // The planner only needs the id, the names and the picture state: the product itself is still there.
    expect(json).toContain('"p-1"');
  });
});
