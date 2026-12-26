// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { useDisposableDatabase } from '@/test/own-database';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import {
  StoredImageDeletionRefused,
  deleteUnreferencedStoredImages,
  type StoredImageStorage,
} from '@/lib/services/stored-image-deletion';
import { canonicalStoredImageKey } from '@/lib/services/stored-image-references';

// Runs the guard migration and the claim against a disposable PostgreSQL. The database must be a fresh
// `stored_image_delete_r2_test` on 127.0.0.1, migrated with `prisma migrate deploy`.
let databaseUrl = process.env.STORED_IMAGE_GUARD_TEST_DATABASE_URL;

const UNAVAILABLE = 'stored image is unavailable';
const GUARD_MISSING = 'stored image guard is missing';
const NOT_CONFIRMED = 'UploadThing did not confirm deletion';

// Every URL shape the matcher must classify the same way in SQL and TypeScript.
export const CANONICAL_VECTORS: Array<[string, string | null]> = [
  ['https://utfs.io/f/abc123.webp', 'abc123.webp'],
  ['https://3kv5vvupx6.ufs.sh/f/r2-key_~1.png', 'r2-key_~1.png'],
  ['https://utfs.io:443/f/abc123.webp', 'abc123.webp'],
  ['https://3kv5vvupx6.ufs.sh:443/f/abc123.webp', 'abc123.webp'],
  ['https://utfs.io/f/abc123.webp?', 'abc123.webp'],
  ['https://utfs.io:443/f/abc123.webp?', 'abc123.webp'],
  // The host is matched in any letter case; the key keeps its case.
  ['https://UTFS.io/f/abc123.webp', 'abc123.webp'],
  ['https://3KV5VVUPX6.UFS.SH/f/ABC123.webp', 'ABC123.webp'],
  ['http://utfs.io/f/abc123.webp', null],
  ['HTTPS://utfs.io/f/abc123.webp', null],
  ['https://utfs.io:8443/f/abc123.webp', null],
  ['https://utfs.io:/f/abc123.webp', null],
  ['https://utfs.io.example.com/f/abc123.webp', null],
  ['https://utfs.io./f/abc123.webp', null],
  ['https://user@utfs.io/f/abc123.webp', null],
  ['https://user@utfs.io/f/abc123.webp', null],
  // A query or a fragment on a canonical URL names the same file: a signed URL protects its file.
  ['https://utfs.io/f/abc123.webp?format=jpg', 'abc123.webp'],
  ['https://utfs.io/f/abc123.webp?x-ut-signature=a%2Fb&expires=1#image', 'abc123.webp'],
  ['https://utfs.io/f/abc123.webp#image', 'abc123.webp'],
  ['https://utfs.io/f/abc123.webp?%ZZ', 'abc123.webp'],
  // Escapes of unreserved characters are decoded first, as a browser resolves them: this is the same file.
  ['https://utfs.io/f/%61bc123.webp', 'abc123.webp'],
  ['https://utfs.io/f/abc%2D123.webp', 'abc-123.webp'],
  ['https://utfs%2Eio/f/abc123.webp', 'abc123.webp'],
  // An encoded delimiter or other reserved escape stays encoded, so it never makes a path canonical.
  ['https://utfs.io/f/abc%3F123.webp', null],
  ['https://utfs.io/f/abc%23123.webp', null],
  ['https://utfs.io/f/abc%2F123.webp', null],
  ['https://utfs.io/f%2Fabc123.webp', null],
  ['https://utfs.io/f/abc123.webp%3Fx=1', null],
  ['https://utfs.io/f/abc123%00.webp', null],
  ['https%3A//utfs.io/f/abc123.webp', null],
  ['https://utfs%3A443/f/abc123.webp', null],
  ['https://utfs.io/f/.hidden', null],
  ['https://utfs.io/f/a/b', null],
  ['https://utfs.io/x/f/abc123.webp', null],
  ['https://utfs.io/f/', null],
  // Tab and line breaks are dropped first, as a browser drops them.
  ['https://utfs.io/f/abc123.webp\n', 'abc123.webp'],
  ['https://utfs.io/f/abc1\t23.webp', 'abc123.webp'],
  ['/f/abc123.webp', null],
  ['https://example.com/f/abc123.webp', null],
  ['', null],
];

let db: PrismaClient;
let categoryId: string;

const newKey = () => `r2-${randomUUID()}.webp`;
const canonicalUrl = (key: string) => `https://utfs.io/f/${key}`;
const opaqueUrl = () => `https://short.example.test/${randomUUID()}`;

function storage(success = true) {
  return {
    deleteFiles: vi.fn(async (keys: string | string[]) => ({
      success,
      deletedCount: success ? [keys].flat().length : 0,
    })),
  } satisfies StoredImageStorage & { deleteFiles: ReturnType<typeof vi.fn> };
}

function product(
  imageUrl: string | null,
  extra: { imageUrlEn?: string | null; localizedImages?: unknown } = {}
) {
  const name = `r2-${randomUUID()}`;
  return db.product.create({
    data: {
      name,
      nameEn: name,
      emoji: '🙂',
      imageUrl,
      categoryId,
      ...extra,
      localizedImages: extra.localizedImages as never,
    },
  });
}

async function variant(extra: {
  imageUrl?: string;
  imageUrlEn?: string;
  localizedImages?: unknown;
}) {
  const p = await product(null);
  const name = `r2-${randomUUID()}`;
  return db.productVariant.create({
    data: {
      name,
      nameEn: name,
      emoji: '🙂',
      productId: p.id,
      imageUrl: extra.imageUrl ?? null,
      imageUrlEn: extra.imageUrlEn ?? null,
      localizedImages: extra.localizedImages as never,
    },
  });
}

async function historyItem(extra: {
  productImageUrl?: string;
  productImageUrlEn?: string;
  localizedImages?: unknown;
}) {
  const user = await db.user.create({ data: { email: `r2-${randomUUID()}@example.test` } });
  const history = await db.listHistory.create({
    data: { listName: `r2-${randomUUID()}`, userId: user.id },
  });
  return db.listHistoryItem.create({
    data: {
      historyId: history.id,
      productName: 'r2',
      productEmoji: '🙂',
      categoryName: 'r2',
      addedAt: new Date(),
      productImageUrl: extra.productImageUrl ?? null,
      productImageUrlEn: extra.productImageUrlEn ?? null,
      localizedImages: extra.localizedImages as never,
    },
  });
}

async function stateOf(key: string) {
  const rows = await db.$queryRaw<Array<{ state: string }>>`
    SELECT state::text AS state FROM stored_image_files WHERE key = ${key}
  `;
  return rows[0]?.state ?? null;
}

// Each test starts from the migrated state: the guard row only, and no picture of this suite.
async function resetSuite() {
  await cleanUp({
    product: () => db.product.deleteMany({ where: { name: { startsWith: 'r2-' } } }),
    productVariant: () => db.productVariant.deleteMany({ where: { name: { startsWith: 'r2-' } } }),
    listHistory: () => db.listHistory.deleteMany({ where: { listName: { startsWith: 'r2-' } } }),
    user: () => db.user.deleteMany({ where: { email: { startsWith: 'r2-' } } }),
    emojiLibraryItem: () =>
      db.emojiLibraryItem.deleteMany({ where: { name: { startsWith: 'r2-' } } }),
    files: () => db.$executeRaw`DELETE FROM stored_image_files WHERE key <> ''`,
    guard: () => db.$executeRaw`
    INSERT INTO stored_image_files (key, state) VALUES ('', 'active') ON CONFLICT (key) DO NOTHING
  `,
  });
}

describe('canonical picture URL policy', () => {
  it.each(CANONICAL_VECTORS)('TypeScript classifies %j as %s', (url, key) => {
    expect(canonicalStoredImageKey(url)).toBe(key);
  });
});

describe.skipIf(!databaseUrl)('stored image guard on disposable PostgreSQL', () => {
  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    const parsed = new URL(databaseUrl!);
    expect(parsed.hostname).toBe('127.0.0.1');
    expect(parsed.pathname).toBe('/stored_image_delete_r2_test');
    databaseUrl = await createDatabase(databaseUrl);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(databaseUrl) });
  });

  beforeAll(async () => {
    const category = await db.category.upsert({
      where: { name: 'r2-category' },
      update: {},
      create: { name: 'r2-category', nameEn: 'r2-category', emoji: '🙂', order: 9_000_001 },
    });
    categoryId = category.id;
  });

  beforeEach(async () => {
    await resetSuite();
  });

  afterEach(async () => {
    await resetSuite();
  });

  afterAll(async () => db?.$disconnect());

  describe('SQL and TypeScript agree on the canonical key', () => {
    it.each(CANONICAL_VECTORS)('SQL classifies %j the same way', async (url, key) => {
      const rows = await db.$queryRaw<Array<{ key: string | null }>>`
        SELECT stored_image_canonical_key(${url}) AS key
      `;
      expect(rows[0].key).toBe(key);
    });
  });

  describe('every stored reference keeps its file, whatever column or language holds it', () => {
    const slots: Array<[string, (url: string) => Promise<unknown>]> = [
      ['products.imageUrl', (url) => product(url)],
      ['products.imageUrlEn (legacy column)', (url) => product(null, { imageUrlEn: url })],
      ['products.localizedImages.ru', (url) => product(null, { localizedImages: { ru: url } })],
      ['products.localizedImages.en', (url) => product(null, { localizedImages: { en: url } })],
      [
        'products.localizedImages.unrecognized key',
        (url) => product(null, { localizedImages: { 'fr-CA': url } }),
      ],
      [
        // Prisma drops a `__proto__` key when it writes JSON, so such an entry comes only from a raw
        // SQL writer. The guard and the claim read the stored JSON, so they must still see it.
        'products.localizedImages.__proto__ own entry (raw SQL writer)',
        async (url) => {
          const row = await product(null);
          await db.$executeRaw`
            UPDATE products SET "localizedImages" = ${`{"__proto__": "${url}"}`}::jsonb WHERE id = ${row.id}
          `;
        },
      ],
      ['product_variants.imageUrl', (url) => variant({ imageUrl: url })],
      ['product_variants.imageUrlEn (legacy column)', (url) => variant({ imageUrlEn: url })],
      ['product_variants.localizedImages.en', (url) => variant({ localizedImages: { en: url } })],
      ['list_history_items.productImageUrl', (url) => historyItem({ productImageUrl: url })],
      [
        'list_history_items.productImageUrlEn (legacy column)',
        (url) => historyItem({ productImageUrlEn: url }),
      ],
      [
        'list_history_items.localizedImages.ru',
        (url) => historyItem({ localizedImages: { ru: url } }),
      ],
      [
        'categories.imageUrl on a non-custom category',
        (url) => db.category.update({ where: { id: categoryId }, data: { imageUrl: url } }),
      ],
      [
        'emoji_library_items.imageUrl',
        (url) =>
          db.emojiLibraryItem.create({
            data: { name: `r2-${randomUUID()}`, imageUrl: url, source: 'upload' },
          }),
      ],
    ];

    it.each(slots)(
      'keeps a file that %s names',
      async (_slot, write) => {
        const key = newKey();
        await write(canonicalUrl(key));
        const s = storage();

        const result = await deleteUnreferencedStoredImages(db, s, [key]);

        expect(result).toMatchObject({ inUse: [key], deleted: 0 });
        expect(s.deleteFiles).not.toHaveBeenCalled();
        await db.category.update({ where: { id: categoryId }, data: { imageUrl: null } });
      },
      20_000
    );
  });

  describe('opaque stored URLs are reported and never decide a deletion', () => {
    it('does not block the deletion of another file, and reports the record and column without the URL', async () => {
      const key = newKey();
      const opaque = opaqueUrl();
      const row = await product(null, {
        imageUrlEn: opaque,
        localizedImages: { en: opaqueUrl(), 'fr-CA': opaqueUrl() },
      });
      const s = storage();

      const result = await deleteUnreferencedStoredImages(db, s, [key]);

      expect(result).toMatchObject({ deleted: 1, inUse: [], unconfirmed: [] });
      expect(s.deleteFiles).toHaveBeenCalledTimes(1);
      expect(await stateOf(key)).toBe('deleted');
      expect(result.opaqueReferences).toEqual(
        expect.arrayContaining([
          { table: 'products', rowId: row.id, column: 'imageUrlEn' },
          { table: 'products', rowId: row.id, column: 'localizedImages.en' },
          { table: 'products', rowId: row.id, column: 'localizedImages.unrecognized' },
        ])
      );
      expect(JSON.stringify(result)).not.toContain('short.example.test');
    });

    it('deliberate boundary: a redirect alias that does not name the key does not protect it, and no URL is resolved', async () => {
      const key = newKey();
      await product(opaqueUrl());
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        const s = storage();
        const result = await deleteUnreferencedStoredImages(db, s, [key]);

        expect(result).toMatchObject({ deleted: 1, inUse: [] });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('an opaque URL that contains the exact key in its query or path does not protect that key', async () => {
      const key = newKey();
      await product(`https://cdn.example.test/proxy?file=${key}`);
      await product(`https://short.example.test/files/${key}`);
      const s = storage();

      expect(await deleteUnreferencedStoredImages(db, s, [key])).toMatchObject({
        deleted: 1,
        inUse: [],
      });
      expect(s.deleteFiles).toHaveBeenCalledTimes(1);
      expect(await stateOf(key)).toBe('deleted');
    });

    it('an opaque URL that contains a removed key is still accepted on write, and an unrelated file is deleted', async () => {
      const removed = newKey();
      const unrelated = newKey();
      await product(`https://cdn.example.test/proxy?file=${removed}`);
      const s = storage();

      expect(await deleteUnreferencedStoredImages(db, s, [unrelated])).toMatchObject({
        deleted: 1,
        inUse: [],
      });
      expect(await deleteUnreferencedStoredImages(db, s, [removed])).toMatchObject({ deleted: 1 });
      expect(await stateOf(removed)).toBe('deleted');

      await expect(
        product(`https://cdn.example.test/proxy?file=${removed}`)
      ).resolves.toBeDefined();
      await expect(product(`https://short.example.test/${removed}`)).resolves.toBeDefined();
    });

    it('a canonical URL of a longer key that contains the requested key does not protect it', async () => {
      const key = newKey();
      const longer = `${key}-copy`;
      await product(canonicalUrl(longer));
      const s = storage();

      expect(await deleteUnreferencedStoredImages(db, s, [key])).toMatchObject({
        deleted: 1,
        inUse: [],
      });
      expect(await stateOf(key)).toBe('deleted');
      expect(await stateOf(longer)).toBeNull();
      await expect(product(canonicalUrl(longer))).resolves.toBeDefined();
    });

    it('a canonical alias of the same key protects it, in every supported spelling', async () => {
      const key = newKey();
      await product(`https://3kv5vvupx6.ufs.sh:443/f/${key}?`);
      const s = storage();

      expect(await deleteUnreferencedStoredImages(db, s, [key])).toMatchObject({ inUse: [key] });
      expect(s.deleteFiles).not.toHaveBeenCalled();
      expect(await stateOf(key)).toBeNull();
    });

    it('after a removal an opaque URL is accepted, but a canonical URL of the removed file is refused', async () => {
      const key = newKey();
      await deleteUnreferencedStoredImages(db, storage(), [key]);
      expect(await stateOf(key)).toBe('deleted');

      await expect(product(opaqueUrl())).resolves.toBeDefined();
      await expect(product(canonicalUrl(key))).rejects.toThrow(UNAVAILABLE);
      // `%72` is `r`, the first character of every key here: the same file, spelled with an escape.
      await expect(product(`https://utfs.io/f/%72${key.slice(1)}`)).rejects.toThrow(UNAVAILABLE);
    });

    it('a raw SQL writer may add an opaque URL while a file is pending, and not a URL that names it', async () => {
      const key = newKey();
      const row = await product(null);
      const failed = await deleteUnreferencedStoredImages(db, storage(false), [key]);
      expect(failed.unconfirmed).toEqual([key]);
      expect(String(failed.error)).toContain(NOT_CONFIRMED);
      expect(await stateOf(key)).toBe('pending');

      await db.$executeRaw`UPDATE products SET "imageUrl" = ${opaqueUrl()} WHERE id = ${row.id}`;
      await expect(
        db.$executeRaw`UPDATE products SET "imageUrl" = ${canonicalUrl(key)} WHERE id = ${row.id}`
      ).rejects.toThrow(UNAVAILABLE);
    });
  });

  describe('claim and writer race', () => {
    it('claim first: a writer that names the file after the claim commits is refused', async () => {
      const key = newKey();
      const s = storage();
      await deleteUnreferencedStoredImages(db, s, [key]);
      expect(await stateOf(key)).toBe('deleted');
      await expect(product(canonicalUrl(key))).rejects.toThrow(UNAVAILABLE);
    });

    it('writer first: a stored URL written before the claim keeps the file and changes nothing', async () => {
      const key = newKey();
      const row = await product(canonicalUrl(key));
      const s = storage();

      expect(await deleteUnreferencedStoredImages(db, s, [key])).toMatchObject({ inUse: [key] });
      expect(s.deleteFiles).not.toHaveBeenCalled();
      expect(await stateOf(key)).toBeNull();
      expect(await db.product.count({ where: { id: row.id, imageUrl: canonicalUrl(key) } })).toBe(
        1
      );
    });

    it('a claim without the guard row refuses before any tombstone or storage request', async () => {
      const key = newKey();
      await db.$executeRaw`DELETE FROM stored_image_files WHERE key = ''`;
      const s = storage();
      await expect(deleteUnreferencedStoredImages(db, s, [key])).rejects.toBeInstanceOf(
        StoredImageDeletionRefused
      );
      await expect(deleteUnreferencedStoredImages(db, s, [key])).rejects.toMatchObject({
        reason: 'guard-missing',
      });
      expect(s.deleteFiles).not.toHaveBeenCalled();
      expect(await stateOf(key)).toBeNull();
    });

    it('a writer that adds a URL is refused while the guard row is missing', async () => {
      await db.$executeRaw`DELETE FROM stored_image_files WHERE key = ''`;
      await expect(product(canonicalUrl(newKey()))).rejects.toThrow(GUARD_MISSING);
    });
  });

  describe('keys and transitions', () => {
    it.each(['short', 'webp', 'a/b', '.hidden-0123456789abcdef', 'r2 with space 0123456789'])(
      'does not claim %j: it is reported as ineligible, with no tombstone and no storage request',
      async (key) => {
        const s = storage();
        const result = await deleteUnreferencedStoredImages(db, s, [key]);

        expect(result).toMatchObject({ ineligible: [key], deleted: 0, inUse: [] });
        expect(s.deleteFiles).not.toHaveBeenCalled();
        expect(await stateOf(key)).toBeNull();
      }
    );

    it('active, then pending after a failed storage request, then deleted on retry', async () => {
      const key = newKey();
      expect(await stateOf(key)).toBeNull();

      const failed = await deleteUnreferencedStoredImages(db, storage(false), [key]);
      expect(failed).toMatchObject({ deleted: 0, unconfirmed: [key] });
      expect(failed.error).toBeInstanceOf(Error);
      expect(await stateOf(key)).toBe('pending');
      await expect(product(canonicalUrl(key))).rejects.toThrow(UNAVAILABLE);

      const retry = storage();
      expect(await deleteUnreferencedStoredImages(db, retry, [key])).toMatchObject({
        deleted: 1,
        unconfirmed: [],
      });
      expect(retry.deleteFiles).toHaveBeenCalledTimes(1);
      expect(await stateOf(key)).toBe('deleted');

      const again = storage();
      expect(await deleteUnreferencedStoredImages(db, again, [key])).toMatchObject({ deleted: 0 });
      expect(again.deleteFiles).not.toHaveBeenCalled();
    });

    it('reports the batches that storage confirmed before a failure, and leaves the rest pending', async () => {
      const keys = Array.from({ length: 12 }, () => newKey());
      let call = 0;
      const s = {
        deleteFiles: vi.fn(async (list: string | string[]) => {
          call += 1;
          if (call === 2) throw new Error('storage unreachable');
          return { success: true, deletedCount: [list].flat().length };
        }),
      };

      const result = await deleteUnreferencedStoredImages(db, s, keys, { storageBatchSize: 10 });

      expect(result.deleted).toBe(10);
      expect(result.unconfirmed).toHaveLength(2);
      expect(result.error).toBeInstanceOf(Error);
      expect(s.deleteFiles).toHaveBeenCalledTimes(2);
      const states = await Promise.all(keys.map(stateOf));
      expect(states.filter((state) => state === 'deleted')).toHaveLength(10);
      expect(states.filter((state) => state === 'pending')).toHaveLength(2);

      const retry = await deleteUnreferencedStoredImages(db, storage(), keys);
      expect(retry).toMatchObject({ deleted: 2, unconfirmed: [] });
    });
  });
});
