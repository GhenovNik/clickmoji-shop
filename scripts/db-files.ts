import { PrismaClient } from '@prisma/client';
import { pathToFileURL } from 'node:url';
import { UTApi } from 'uploadthing/server';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import {
  deleteUnreferencedStoredImages,
  StoredImageDeletionRefused,
  type DeletionResult,
} from '../src/lib/services/stored-image-deletion';
import {
  namedStoredFileKeys,
  opaqueStoredImageReferences,
  type OpaqueReference,
} from '../src/lib/services/stored-image-references';
import {
  listAllStoredFiles,
  selectUnusedUploads,
  UNATTACHED_UPLOAD_MIN_AGE_MS,
  type KeptFile,
} from './lib/stored-file-listing';

type Command = 'cleanup-orphaned-files' | 'cleanup-unused-images';
const commands: Command[] = ['cleanup-orphaned-files', 'cleanup-unused-images'];

function usage() {
  console.log('Usage: npx tsx scripts/db-files.ts <command> [--dry-run]');
  console.log('Available commands:', commands.join(', '));
  console.log('--dry-run previews candidates without claiming or deleting files.');
  console.log('--help prints this usage and exits without connecting to the database or storage.');
}

// One claim rechecks every reference under the guard, so the claims are grouped: a cleanup of N files
// scans the references about N / CLAIM_GROUP_SIZE times, and the storage requests stay 10 keys each.
export const CLAIM_GROUP_SIZE = 200;

// What a run did. A run that could not confirm every deletion throws instead of returning.
export type CleanupSummary = {
  deleted: number;
  inUse: number;
  ineligible: number;
};

// Lists what a cleanup would claim (dry run) or claims it (real run). Order of a real run: read the
// pending retries, list UploadThing (a failure is kept and reported), wait for the grace period,
// retry the pending deletions, then claim the unused files. The pending retries run even when the
// listing failed, and unused files are claimed only from a complete listing.
export async function cleanupStoredImages(
  db: PrismaClient,
  storage: Pick<UTApi, 'listFiles' | 'deleteFiles'>,
  {
    dryRun = false,
    gracePeriodMs = 0,
    now = Date.now(),
    minUploadAgeMs = UNATTACHED_UPLOAD_MIN_AGE_MS,
  } = {}
): Promise<CleanupSummary> {
  const pending = (
    await db.storedImageFile.findMany({ where: { state: 'pending' }, select: { key: true } })
  ).map(({ key }) => key);

  let files: Awaited<ReturnType<typeof listAllStoredFiles>> = [];
  let listingError: unknown = null;
  try {
    files = await listAllStoredFiles(storage);
  } catch (error) {
    listingError = error;
    console.error('Listing UploadThing files failed:', errorText(error));
  }

  const listedKeys = files.map(({ key }) => key);
  const named = await namedStoredFileKeys(db, listedKeys);
  const { unused, kept } = selectUnusedUploads(files, (key) => named.has(key), {
    now,
    minAgeMs: minUploadAgeMs,
  });
  const opaque = await opaqueStoredImageReferences(db);
  const totalSizeMB = (unused.reduce((sum, file) => sum + file.size, 0) / 1024 / 1024).toFixed(2);

  printPlan({
    listedCount: files.length,
    unused,
    kept,
    opaque,
    pending,
    totalSizeMB,
    minUploadAgeMs,
    dryRun,
  });

  if (dryRun) {
    if (listingError) throw listingError;
    return { deleted: 0, inUse: 0, ineligible: 0 };
  }
  if (pending.length === 0 && unused.length === 0) {
    if (listingError) throw listingError;
    return { deleted: 0, inUse: 0, ineligible: 0 };
  }

  if (gracePeriodMs > 0) {
    console.log(
      `Deletion is permanent. Press Ctrl+C to cancel within ${gracePeriodMs / 1000} seconds.`
    );
    await new Promise((resolve) => setTimeout(resolve, gracePeriodMs));
  }

  const totals = {
    deleted: 0,
    inUse: 0,
    ineligible: 0,
    failed: [] as string[],
    errors: [] as unknown[],
  };
  await claimGroups(db, storage, pending, 'pending retry', totals);
  if (listingError === null) {
    await claimGroups(
      db,
      storage,
      unused.map(({ key }) => key),
      'unused file',
      totals
    );
  }

  console.log(
    `Storage deleted ${totals.deleted} files. Kept ${totals.inUse} that are in use and ${totals.ineligible} that are not claimable keys.`
  );
  if (opaque.length > 0) {
    console.log(
      `Skipped ${opaque.length} opaque stored picture reference(s); they never decide a deletion.`
    );
  }
  if (totals.failed.length > 0) {
    console.error(
      `Deletion not confirmed for ${totals.failed.length} key(s); these stay pending. Keys:\n${totals.failed.join('\n')}`
    );
  }
  if (totals.failed.length > 0 || listingError !== null) {
    throw new Error(
      [
        totals.failed.length > 0
          ? `Deletion not confirmed for ${totals.failed.length} key(s). Rerun to retry.`
          : null,
        listingError !== null
          ? 'Listing UploadThing files failed; pending retries ran, unused files were not claimed. Rerun to clean them.'
          : null,
      ]
        .filter(Boolean)
        .join(' '),
      { cause: totals.errors[0] ?? listingError }
    );
  }
  return { deleted: totals.deleted, inUse: totals.inUse, ineligible: totals.ineligible };
}

// Claims the keys in groups. A refused claim (guard missing) stops the whole cleanup; any other
// error is counted for the keys of its group, which stay pending or unclaimed for a retry.
async function claimGroups(
  db: PrismaClient,
  storage: Pick<UTApi, 'deleteFiles'>,
  keys: string[],
  label: string,
  totals: {
    deleted: number;
    inUse: number;
    ineligible: number;
    failed: string[];
    errors: unknown[];
  }
) {
  for (let i = 0; i < keys.length; i += CLAIM_GROUP_SIZE) {
    const group = keys.slice(i, i + CLAIM_GROUP_SIZE);
    let result: DeletionResult;
    try {
      result = await deleteUnreferencedStoredImages(db, storage, group, { storageBatchSize: 10 });
    } catch (error) {
      if (error instanceof StoredImageDeletionRefused) throw error;
      totals.failed.push(...group);
      totals.errors.push(error);
      console.error(`Deletion batch (${label}) failed:`, errorText(error));
      continue;
    }
    totals.deleted += result.deleted;
    totals.inUse += result.inUse.length;
    totals.ineligible += result.ineligible.length;
    if (result.ineligible.length > 0) {
      console.log(
        `Not claimable (too short or not a storage key): ${result.ineligible.join(', ')}`
      );
    }
    if (result.unconfirmed.length > 0) {
      totals.failed.push(...result.unconfirmed);
      if (result.error !== undefined) totals.errors.push(result.error);
      console.error(`Deletion not confirmed (${label}): ${errorText(result.error)}`);
    }
  }
}

function printPlan({
  listedCount,
  unused,
  kept,
  opaque,
  pending,
  totalSizeMB,
  minUploadAgeMs,
  dryRun,
}: {
  listedCount: number;
  unused: Array<{ key: string; name: string; size: number }>;
  kept: KeptFile[];
  opaque: OpaqueReference[];
  pending: string[];
  totalSizeMB: string;
  minUploadAgeMs: number;
  dryRun: boolean;
}) {
  console.log(`Listed ${listedCount} UploadThing files.`);
  console.log(
    `${dryRun ? 'Would claim' : 'Claiming'} ${unused.length} files that no stored URL names (estimated ${totalSizeMB} MB; the size is an estimate, not a confirmed reclaim).`
  );
  for (const file of unused) {
    console.log(`  ${file.name} (${file.key}, ${(file.size / 1024).toFixed(2)} KB)`);
  }
  const keptByReason = new Map<string, number>();
  for (const { reason } of kept) keptByReason.set(reason, (keptByReason.get(reason) ?? 0) + 1);
  if (kept.length > 0) {
    const summary = [...keptByReason].map(([reason, count]) => `${reason}: ${count}`).join(', ');
    console.log(
      `Kept ${kept.length} listed files (${summary}). Uploads younger than ${minUploadAgeMs / 3_600_000} hours may not be attached yet.`
    );
  }
  if (opaque.length > 0) {
    console.log(
      `Skipped ${opaque.length} opaque stored picture reference(s): not a canonical UploadThing URL, so it is not used to decide a deletion and never blocks another file. A redirect behind such a URL is not resolved (see scripts/README-cleanup-images.md).`
    );
    for (const { table, rowId, column } of opaque) {
      console.log(`  ${table} ${rowId} ${column} (reason: opaque-url)`);
    }
  }
  if (pending.length > 0) {
    console.log(`Pending deletion retries (${pending.length}): ${pending.join(', ')}`);
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function main() {
  const [command, ...flags] = process.argv.slice(2);
  if (command === '--help' || command === '-h' || flags.includes('--help')) {
    usage();
    return 0;
  }
  if (!commands.includes(command as Command) || flags.some((flag) => flag !== '--dry-run')) {
    usage();
    return command ? 1 : 0;
  }

  const db = new PrismaClient({ adapter: createPrismaPgAdapter() });
  try {
    await cleanupStoredImages(db, new UTApi(), {
      dryRun: flags.includes('--dry-run'),
      gracePeriodMs: command === 'cleanup-orphaned-files' ? 5000 : 0,
    });
    return 0;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error('DB files error:', error);
      process.exitCode = 1;
    });
}
