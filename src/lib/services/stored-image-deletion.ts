import { Prisma, type PrismaClient, type StoredImageFile } from '@prisma/client';
import { OperatorError } from '../operator-error';
import {
  isClaimableStoredFileKey,
  namedStoredFileKeys,
  opaqueStoredImageReferences,
  type OpaqueReference,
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

export type DeletionResult = {
  // Files that storage confirmed as removed by this call.
  deleted: number;
  // Requested keys that a stored canonical URL names. They are kept, and nothing about them is deleted.
  // An opaque stored URL never keeps a key, even one it contains.
  inUse: string[];
  // Requested keys that are not claimable (see isClaimableStoredFileKey). They are never claimed or
  // sent to storage.
  ineligible: string[];
  // Stored URLs that the claim cannot resolve to a canonical key, by record. They are skipped: they
  // never decide a deletion and never block the deletion of any file.
  opaqueReferences: OpaqueReference[];
  // Keys that were claimed but not confirmed by storage (the failed batch and the batches after it).
  // They stay pending, and a later call retries them.
  unconfirmed: string[];
  // The first storage failure. The batches after it were not sent.
  error?: unknown;
};

const DEFAULT_STORAGE_BATCH_SIZE = 10;
const DEFAULT_STORAGE_TIMEOUT_MS = 20_000;

// The claim refused before it changed anything: no tombstone was written and no storage request was
// sent. `guard-missing`: the guard row (key '') is not exactly one row, so writers are not held back.
export class StoredImageDeletionRefused extends OperatorError {
  readonly reason: 'guard-missing';

  constructor(message: string) {
    super(message);
    this.name = 'StoredImageDeletionRefused';
    this.reason = 'guard-missing';
  }
}

// Deletes the given storage keys that no stored URL names. Claims are serialized with writers by the
// guard row of the migration (key ''): the claim updates it before it reads the references, and every
// writer holds it while it commits. A key is tombstoned ('pending') before the storage request, so a
// retry can run again safely and a late writer naming the key is refused.
export async function deleteUnreferencedStoredImages(
  db: PrismaClient,
  storage: StoredImageStorage,
  keys: string[],
  options: DeletionOptions = {}
): Promise<DeletionResult> {
  const storageBatchSize = options.storageBatchSize ?? DEFAULT_STORAGE_BATCH_SIZE;
  const storageTimeoutMs = options.storageTimeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;
  const requested = [...new Set(keys)].sort();
  const claimable = requested.filter(isClaimableStoredFileKey);
  const result: DeletionResult = {
    deleted: 0,
    inUse: [],
    ineligible: requested.filter((key) => !isClaimableStoredFileKey(key)),
    opaqueReferences: [],
    unconfirmed: [],
  };
  if (claimable.length === 0) return result;

  const claim = await db.$transaction(
    async (tx) => {
      // Exclusive on the guard: waits for writers in flight and holds back new ones until commit.
      // Exactly one row must be claimed. With none, nothing is held back and the claim would run
      // unserialized, so it refuses before any tombstone or storage request.
      const guards =
        await tx.$executeRaw`UPDATE stored_image_files SET state = 'active' WHERE key = ''`;
      if (guards !== 1) {
        throw new StoredImageDeletionRefused(
          'stored image guard row is missing; the deletion claim was refused'
        );
      }
      // Read after the guard is held, so every committed writer is visible here.
      const named = await namedStoredFileKeys(tx, claimable);
      const opaqueReferences = await opaqueStoredImageReferences(tx);
      const unnamed = claimable.filter((key) => !named.has(key));
      if (unnamed.length > 0) {
        await tx.$executeRaw`
          INSERT INTO stored_image_files (key)
          SELECT key FROM unnest(ARRAY[${Prisma.join(unnamed)}]::text[]) AS files(key)
          ON CONFLICT (key) DO NOTHING
        `;
      }
      // Pending keys are retried here too: they are unnamed by construction, since a named key is
      // never tombstoned and a tombstoned key cannot be named by a later write.
      const files =
        unnamed.length === 0
          ? []
          : await tx.$queryRaw<StoredImageFile[]>`
              SELECT key, state FROM stored_image_files
              WHERE key IN (${Prisma.join(unnamed)})
              ORDER BY key
            `;
      const pending = files.filter(({ state }) => state !== 'deleted').map(({ key }) => key);
      await tx.storedImageFile.updateMany({
        where: { key: { in: pending }, state: 'active' },
        data: { state: 'pending' },
      });
      return {
        inUse: claimable.filter((key) => named.has(key)),
        opaqueReferences,
        pending,
      };
    },
    { isolationLevel: 'ReadCommitted', timeout: 30_000 }
  );
  result.inUse = claim.inUse;
  result.opaqueReferences = claim.opaqueReferences;
  if (claim.pending.length === 0) return result;

  for (let i = 0; i < claim.pending.length; i += storageBatchSize) {
    const batch = claim.pending.slice(i, i + storageBatchSize);
    try {
      result.deleted += await deleteTombstonedBatch(db, storage, batch, storageTimeoutMs);
    } catch (error) {
      // Stop at the first failure: the failed batch and the rest stay pending for a retry.
      result.error = error;
      result.unconfirmed = claim.pending.slice(i);
      break;
    }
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
      if (!response.success) throw new OperatorError('UploadThing did not confirm deletion');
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
    timer = setTimeout(
      () => reject(new OperatorError(`UploadThing did not answer within ${ms} ms`)),
      ms
    );
  });
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
}
