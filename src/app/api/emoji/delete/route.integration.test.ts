// @vitest-environment node
import { withCleanup } from '@/test/disposable-cleanup';
import { useDisposableDatabase } from '@/test/own-database';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupStoredImages } from '../../../../../scripts/db-files';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import { storedImageUrlText } from '@/lib/services/stored-image-references';
import { DELETE } from './route';

const { deleteFiles } = vi.hoisted(() => ({ deleteFiles: vi.fn() }));

vi.mock('uploadthing/server', () => ({
  UTApi: class {
    deleteFiles = deleteFiles;
  },
}));
vi.mock('@/lib/auth-guards', () => ({ requireAdmin: async () => ({}) }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_request: Request, key: string) => key }));
vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return db;
  },
}));

let databaseUrl = process.env.STORED_IMAGE_TEST_DATABASE_URL;
let db: PrismaClient;

function requestDelete(imageUrl: string) {
  return DELETE(
    new Request('http://localhost/api/emoji/delete', {
      method: 'DELETE',
      body: JSON.stringify({ imageUrl }),
    })
  );
}

function fixture({ uploadedAt = 0 }: { uploadedAt?: number } = {}) {
  const key = `age1472-${randomUUID()}.webp`;
  const imageUrl = `https://utfs.io/f/${key}`;
  const files = new Set([key]);
  const storage = {
    deleteFiles,
    listFiles: vi.fn(async () => ({
      hasMore: false,
      files: [...files].map((key) => ({
        name: key,
        key,
        id: key,
        size: 1000,
        customId: null,
        status: 'Uploaded' as const,
        uploadedAt,
      })),
    })),
  };

  function remove(keys: string | string[]) {
    const deletedCount = [keys].flat().filter((file) => files.delete(file)).length;
    return { success: true, deletedCount };
  }

  deleteFiles.mockImplementation(remove);
  return { key, imageUrl, files, storage, remove };
}

describe('emoji delete request checks', () => {
  beforeEach(() => {
    deleteFiles.mockClear();
  });

  it.each([
    'https://example.com/f/0123456789abcdef-picture.webp',
    'https://utfs.io.example.com/f/0123456789abcdef-picture.webp',
    'https://utfs.io/f/jpg',
    'https://utfs.io/f/0123456789abcdef-picture.webp?format=jpg',
    // The direct admin delete keeps refusing a signed URL; reference matching still recognizes it.
    'https://utfs.io/f/0123456789abcdef-picture.webp?x-ut-signature=1#image',
  ])('refuses %s before any storage request', async (imageUrl) => {
    const response = await requestDelete(imageUrl);

    expect(response.status).toBe(400);
    expect(deleteFiles).not.toHaveBeenCalled();
  });
});

describe.skipIf(!databaseUrl)('stored image deletion on disposable PostgreSQL', () => {
  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    const parsed = new URL(databaseUrl!);
    expect(parsed.hostname).toBe('127.0.0.1');
    expect(parsed.pathname).toBe('/stored_image_delete_test');
    databaseUrl = await createDatabase(databaseUrl);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(databaseUrl) });
  });

  beforeEach(async () => {
    deleteFiles.mockReset();
    // A tombstone refuses a stored URL that names its file, so each test starts with none.
    await db.$executeRaw`DELETE FROM stored_image_files WHERE key <> ''`;
  });
  afterAll(async () => db?.$disconnect());

  it('does not leave a live reference introduced after the unused decision pointing to a removed file', async () => {
    const { key, imageUrl, files, remove } = fixture();
    let attached = false;
    deleteFiles.mockImplementationOnce(async (keys: string | string[]) => {
      try {
        await db.emojiLibraryItem.create({
          data: { imageUrl, name: 'AGE-1472 race', source: 'upload' },
        });
        attached = true;
      } catch (error) {
        expect(error).toHaveProperty(
          'message',
          expect.stringContaining('stored image is unavailable')
        );
      }
      return remove(keys);
    });

    const scenario = async () => {
      const response = await requestDelete(imageUrl);
      expect(response.status).toBe(200);
      expect(attached && !files.has(key)).toBe(false);
    };
    await withCleanup(scenario, {
      emojiLibraryItem: () => db.emojiLibraryItem.deleteMany({ where: { imageUrl } }),
    });
  });

  it('refuses a canonical alias of the file, written while the file is being deleted', async () => {
    const { key, imageUrl, files, remove } = fixture();
    const alias = `https://3kv5vvupx6.ufs.sh/f/${key}`;
    let refused = false;
    deleteFiles.mockImplementationOnce(async (keys: string | string[]) => {
      try {
        await db.emojiLibraryItem.create({
          data: { imageUrl: alias, name: key, source: 'upload' },
        });
      } catch (error) {
        refused = String(error).includes('stored image is unavailable');
      }
      return remove(keys);
    });

    const scenario = async () => {
      expect((await requestDelete(imageUrl)).status).toBe(200);
      expect(files.has(key)).toBe(false);
      expect(refused).toBe(true);
      expect(await db.emojiLibraryItem.count({ where: { imageUrl: alias } })).toBe(0);
    };
    await withCleanup(scenario, {
      emojiLibraryItem: () => db.emojiLibraryItem.deleteMany({ where: { imageUrl: alias } }),
    });
  });

  it('keeps the SQL and TypeScript URL text identical for the aliases the claim must match', async () => {
    const urls = [
      'https://cdn.example/f/example/..',
      'https://cdn.example/f/example/%2e%2e',
      'custom:example',
      'https://cdn.example/f/ex%61mple?token=1#fragment',
      'https://cdn.example/f/a%2Db\t%0Ac.webp',
      'https://cdn.example/f/%C3%A9.webp',
    ];
    for (const url of urls) {
      const [row] = await db.$queryRaw<Array<{ text: string | null }>>`
        SELECT stored_image_url_text(${url}) AS text
      `;
      expect(row.text, url).toBe(storedImageUrlText(url));
    }
  });

  it('accepts the explicit default port as the same file, and deletes it', async () => {
    const { key, imageUrl, files } = fixture();
    const withPort = imageUrl.replace('https://utfs.io/', 'https://utfs.io:443/');
    expect(withPort).not.toBe(imageUrl);

    const response = await requestDelete(withPort);

    expect(response.status).toBe(200);
    expect(deleteFiles).toHaveBeenCalledExactlyOnceWith([key]);
    expect(files.has(key)).toBe(false);
  });

  it('rejects a key that is not a plain storage key without calling storage', async () => {
    const response = await requestDelete('https://utfs.io/f/a%20b');
    expect(response.status).toBe(400);
    expect(deleteFiles).not.toHaveBeenCalled();
  });

  it('does not keep a file that only an opaque stored URL names by its text, written after the listing', async () => {
    const { key, imageUrl, files, storage } = fixture();
    const marker = randomUUID();
    const category = await db.category.create({
      data: { name: marker, nameEn: marker, emoji: 'x', order: -1 },
    });
    // Not a canonical storage URL (its host is not a picture host), so it names no file and keeps none.
    const alias = `https://cdn.ufs.sh/f/${key.replace('-', '%2D')}?token=fixture#image`;
    const listFiles = storage.listFiles.getMockImplementation()!;
    storage.listFiles.mockImplementationOnce(async () => {
      await db.product.create({
        data: {
          categoryId: category.id,
          name: marker,
          nameEn: marker,
          emoji: 'x',
          localizedImages: { 'pt-BR': alias },
        },
      });
      return listFiles();
    });

    const scenario = async () => {
      await cleanupStoredImages(db, storage);
      expect(files.has(key)).toBe(false);
      expect(deleteFiles).toHaveBeenCalledExactlyOnceWith([key]);
      expect((await requestDelete(imageUrl)).status).toBe(200);
      expect(deleteFiles).toHaveBeenCalledExactlyOnceWith([key]);
    };
    await withCleanup(scenario, {
      product: () => db.product.deleteMany({ where: { categoryId: category.id } }),
      category: () => db.category.delete({ where: { id: category.id } }),
    });
  });

  it('deletes a file that no stored URL names, while an opaque URL that names no file stays stored', async () => {
    const { key, imageUrl, files, storage } = fixture();
    const marker = randomUUID();
    const category = await db.category.create({
      data: { name: marker, nameEn: marker, emoji: 'x', order: -1 },
    });
    await db.product.create({
      data: {
        categoryId: category.id,
        name: marker,
        nameEn: marker,
        emoji: 'x',
        imageUrlEn: `https://short.example.test/${randomUUID()}`,
      },
    });

    const scenario = async () => {
      const response = await requestDelete(imageUrl);
      expect(response.status).toBe(200);
      expect(deleteFiles).toHaveBeenCalledExactlyOnceWith([key]);
      expect(files.has(key)).toBe(false);
      expect(await db.product.count({ where: { categoryId: category.id } })).toBe(1);
    };
    await withCleanup(scenario, {
      product: () => db.product.deleteMany({ where: { categoryId: category.id } }),
      category: () => db.category.delete({ where: { id: category.id } }),
    });
  });

  it('previews without claiming and sends one storage request across concurrent API and cleanup calls', async () => {
    const { key, imageUrl, files, storage } = fixture();

    await cleanupStoredImages(db, storage, { dryRun: true });
    expect(await db.storedImageFile.findUnique({ where: { key } })).toBeNull();
    expect(deleteFiles).not.toHaveBeenCalled();

    const [, response] = await Promise.all([
      cleanupStoredImages(db, storage),
      requestDelete(imageUrl),
    ]);
    expect(response.status).toBe(200);
    expect((await requestDelete(imageUrl)).status).toBe(200);
    expect(deleteFiles).toHaveBeenCalledExactlyOnceWith([key]);
    expect(files.has(key)).toBe(false);
    // After the removal, the plain URL and its signed spelling are both refused: the same file.
    await expect(
      db.emojiLibraryItem.create({
        data: { imageUrl, name: key, source: 'upload' },
      })
    ).rejects.toThrow('stored image is unavailable');
    await expect(
      db.emojiLibraryItem.create({
        data: { imageUrl: `${imageUrl}?signed=1`, name: key, source: 'upload' },
      })
    ).rejects.toThrow('stored image is unavailable');
  });

  it('keeps a file that a live signed stored URL names, and refuses that signed URL after the removal', async () => {
    const { key, imageUrl, files, storage } = fixture();
    const signed = `${imageUrl}?x-ut-signature=fixture&expires=1#image`;
    await db.emojiLibraryItem.create({ data: { imageUrl: signed, name: key, source: 'upload' } });

    const scenario = async () => {
      // The live signed reference names the file, so the plain-URL request is answered 409 with no storage call.
      expect((await requestDelete(imageUrl)).status).toBe(409);
      expect(deleteFiles).not.toHaveBeenCalled();
      expect(files.has(key)).toBe(true);
      await cleanupStoredImages(db, storage, { dryRun: true });
      expect(files.has(key)).toBe(true);

      await db.emojiLibraryItem.deleteMany({ where: { imageUrl: signed } });
      expect((await requestDelete(imageUrl)).status).toBe(200);
      expect(files.has(key)).toBe(false);
      await expect(
        db.emojiLibraryItem.create({
          data: { imageUrl: signed, name: key, source: 'upload' },
        })
      ).rejects.toThrow('stored image is unavailable');
    };
    await withCleanup(scenario, {
      emojiLibraryItem: () => db.emojiLibraryItem.deleteMany({ where: { imageUrl: signed } }),
    });
  });

  it('rejects a stale writer with a snapshot from before the deletion claim', async () => {
    const { key, imageUrl, files } = fixture();

    await expect(
      db.$transaction(
        async (tx) => {
          expect(await tx.storedImageFile.findUnique({ where: { key } })).toBeNull();
          expect((await requestDelete(imageUrl)).status).toBe(200);
          await tx.emojiLibraryItem.create({ data: { imageUrl, name: key, source: 'upload' } });
        },
        { isolationLevel: 'RepeatableRead' }
      )
    ).rejects.toThrow(/serializ|write conflict/i);
    expect(files.has(key)).toBe(false);
    expect(await db.emojiLibraryItem.count({ where: { imageUrl } })).toBe(0);
  });

  it('retries a pending key even when the first storage response is lost after removal', async () => {
    const { key, imageUrl, files, storage, remove } = fixture();
    deleteFiles.mockImplementationOnce(async (keys: string | string[]) => {
      remove(keys);
      throw new Error('connection lost after storage removed the file');
    });

    expect((await requestDelete(imageUrl)).status).toBe(500);
    expect(files.has(key)).toBe(false);
    expect(await db.storedImageFile.findUnique({ where: { key } })).toMatchObject({
      state: 'pending',
    });
    await expect(
      db.emojiLibraryItem.create({ data: { imageUrl, name: key, source: 'upload' } })
    ).rejects.toThrow('stored image is unavailable');

    await cleanupStoredImages(db, storage);
    expect(deleteFiles.mock.calls).toEqual([[[key]], [[key]]]);
    expect(await db.storedImageFile.findUnique({ where: { key } })).toMatchObject({
      state: 'deleted',
    });
  });

  it('keeps an unattached upload younger than the minimum age', async () => {
    const { key, files, storage } = fixture({ uploadedAt: Date.now() });

    await cleanupStoredImages(db, storage);

    expect(deleteFiles).not.toHaveBeenCalled();
    expect(files.has(key)).toBe(true);
  });

  it('retries a pending key when the storage listing fails, and still reports the listing', async () => {
    const { key, imageUrl, files, storage, remove } = fixture();
    deleteFiles.mockImplementationOnce(async (keys: string | string[]) => {
      remove(keys);
      throw new Error('connection lost after storage removed the file');
    });
    expect((await requestDelete(imageUrl)).status).toBe(500);

    const unlistable = {
      ...storage,
      listFiles: vi.fn(async () => {
        throw new Error('listing unavailable');
      }),
    };
    await expect(cleanupStoredImages(db, unlistable)).rejects.toThrow(
      'Listing UploadThing files failed'
    );

    expect(files.has(key)).toBe(false);
    expect(deleteFiles.mock.calls).toEqual([[[key]], [[key]]]);
    expect(await db.storedImageFile.findUnique({ where: { key } })).toMatchObject({
      state: 'deleted',
    });
  });
});
