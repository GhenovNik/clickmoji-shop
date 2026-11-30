import { Prisma, type PrismaClient, type StoredImageFile } from '@prisma/client';
import {
  collectReferencedFileKeys,
  isDeletableStoredFileKey,
  type ExtraReferences,
} from './stored-image-references';

export type StoredImageStorage = {
  deleteFiles(keys: string | string[]): Promise<{ success: boolean; deletedCount: number }>;
};

export type DeletionOptions = {
  // Keys per storage request. One claim covers the whole `keys` list, so a large cleanup pays for
  // one reference scan under the guard per group, not per storage request.
  storageBatchSize?: number;
  // Upper bound on one storage request, shorter than the transaction timeout below. The request
  // itself cannot be cancelled: a key that timed out stays pending, and a retry is idempotent
  // (storage reports the file already gone, and the key is marked deleted).
  storageTimeoutMs?: number;
};

const DEFAULT_STORAGE_BATCH_SIZE = 10;
const DEFAULT_STORAGE_TIMEOUT_MS = 20_000;

// Deletes the given storage keys that no reference names. Claims are serialized with writers by
// the guard row of the migration (key ''): the claim updates it before it reads the references,
// and every writer holds it while it commits. A key is tombstoned ('pending') before the storage
// request, so a retry can run again safely and a late writer is refused.
// A key that is not a plain storage key, or that a reference names, is kept and reported in inUse.
export async function deleteUnreferencedStoredImages(
  db: PrismaClient,
  storage: StoredImageStorage,
  keys: string[],
  extraReferences: ExtraReferences,
  options: DeletionOptions = {}
) {
  const storageBatchSize = options.storageBatchSize ?? DEFAULT_STORAGE_BATCH_SIZE;
  const storageTimeoutMs = options.storageTimeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;
  const requested = [...new Set(keys)].sort();
  const result = {
    inUse: requested.filter((key) => !isDeletableStoredFileKey(key)),
    deleted: 0,
  };
  const fileKeys = requested.filter(isDeletableStoredFileKey);
  if (fileKeys.length === 0) return result;

  const pending = await db.$transaction(
    async (tx) => {
      // Exclusive on the guard: waits for writers in flight and holds back new ones until commit.
      await tx.$executeRaw`UPDATE stored_image_files SET state = 'active' WHERE key = ''`;
      await tx.$executeRaw`
        INSERT INTO stored_image_files (key)
        SELECT key FROM unnest(ARRAY[${Prisma.join(fileKeys)}]::text[]) AS files(key)
        ON CONFLICT (key) DO NOTHING
      `;
      const files = await tx.$queryRaw<StoredImageFile[]>`
        SELECT key, state FROM stored_image_files
        WHERE key IN (${Prisma.join(fileKeys)})
        ORDER BY key
      `;
      // Read after the guard is held, so every committed writer is visible here.
      const { referencesFile } = await collectReferencedFileKeys(tx, extraReferences);
      result.inUse.push(...files.filter(({ key }) => referencesFile(key)).map(({ key }) => key));
      const claim = files
        .filter(({ key, state }) => state !== 'deleted' && !referencesFile(key))
        .map(({ key }) => key);
      await tx.storedImageFile.updateMany({
        where: { key: { in: claim }, state: 'active' },
        data: { state: 'pending' },
      });
      return claim;
    },
    { isolationLevel: 'ReadCommitted', timeout: 30_000 }
  );
  if (pending.length === 0) return result;

  for (let i = 0; i < pending.length; i += storageBatchSize) {
    const batch = pending.slice(i, i + storageBatchSize);
    result.deleted += await deleteTombstonedBatch(db, storage, batch, storageTimeoutMs);
  }
  return result;
}

// Sends one storage request for tombstoned keys. The row lock is held only for this batch, and the
// request is bounded, so a slow provider cannot hold the claim's connection or every pending row.
async function deleteTombstonedBatch(
  db: PrismaClient,
  storage: StoredImageStorage,
  batch: string[],
  storageTimeoutMs: number
) {
  return db.$transaction(
    async (tx) => {
      const files = await tx.$queryRaw<Array<Pick<StoredImageFile, 'key'>>>`
        SELECT key FROM stored_image_files
        WHERE key IN (${Prisma.join(batch)}) AND state = 'pending'
        ORDER BY key FOR UPDATE
      `;
      if (files.length === 0) return 0;
      const deleting = files.map(({ key }) => key);
      const response = await withDeadline(storage.deleteFiles(deleting), storageTimeoutMs);
      if (!response.success) throw new Error('UploadThing did not confirm deletion');
      await tx.storedImageFile.updateMany({
        where: { key: { in: deleting } },
        data: { state: 'deleted' },
      });
      return response.deletedCount;
    },
    { isolationLevel: 'ReadCommitted', timeout: 60_000 }
  );
}

// Rejects when the storage request has not answered within `ms`. The request keeps running; the
// caller treats the keys as unconfirmed and leaves them pending.
function withDeadline<T>(request: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`UploadThing did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
}
