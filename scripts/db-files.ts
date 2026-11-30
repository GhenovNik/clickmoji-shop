import { PrismaClient } from '@prisma/client';
import { pathToFileURL } from 'node:url';
import { UTApi } from 'uploadthing/server';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { collectReferencedFileKeys } from '../src/lib/services/stored-image-references';
import { deleteUnreferencedStoredImages } from '../src/lib/services/stored-image-deletion';
import { legacyEnglishReferences } from './lib/legacy-picture-references';
import {
  listAllStoredFiles,
  selectUnusedUploads,
  UNATTACHED_UPLOAD_MIN_AGE_MS,
} from './lib/stored-file-listing';

type Command = 'cleanup-orphaned-files' | 'cleanup-unused-images';
const commands: Command[] = ['cleanup-orphaned-files', 'cleanup-unused-images'];

function usage() {
  console.log('Usage: npx tsx scripts/db-files.ts <command> [--dry-run]');
  console.log('Available commands:', commands.join(', '));
  console.log('--dry-run previews candidates without claiming or deleting files.');
}

// One claim rechecks every reference under the guard, so the claims are grouped: a cleanup of N files
// scans the references about N / CLAIM_GROUP_SIZE times, and the storage requests stay 10 keys each.
export const CLAIM_GROUP_SIZE = 200;

export async function cleanupStoredImages(
  db: PrismaClient,
  storage: Pick<UTApi, 'listFiles' | 'deleteFiles'>,
  {
    dryRun = false,
    gracePeriodMs = 0,
    now = Date.now(),
    minUploadAgeMs = UNATTACHED_UPLOAD_MIN_AGE_MS,
  } = {}
) {
  // Read before the listing and independent of it: a retry of an interrupted deletion must run
  // even when UploadThing cannot be listed.
  const pending = await db.storedImageFile.findMany({
    where: { state: 'pending' },
    select: { key: true },
  });

  console.log('Checking database for used images...');
  const {
    keys: usedFileKeys,
    referencesFile,
    counts,
  } = await collectReferencedFileKeys(db, legacyEnglishReferences);
  console.log(`Found ${usedFileKeys.size} files in use`, counts);

  let files: Awaited<ReturnType<typeof listAllStoredFiles>> = [];
  let listingError: unknown = null;
  try {
    files = await listAllStoredFiles(storage);
  } catch (error) {
    listingError = error;
    console.error('Listing UploadThing files failed:', error);
  }

  const { unused: unusedFiles, recent } = selectUnusedUploads(files, referencesFile, {
    now,
    minAgeMs: minUploadAgeMs,
  });
  const candidates = [
    ...new Set([...unusedFiles.map(({ key }) => key), ...pending.map(({ key }) => key)]),
  ];
  const totalSizeMB = (unusedFiles.reduce((sum, file) => sum + file.size, 0) / 1024 / 1024).toFixed(
    2
  );

  console.log(`Found ${unusedFiles.length} unused listed files (estimated ${totalSizeMB} MB):`);
  for (const file of unusedFiles) {
    console.log(`  ${file.name} (${file.key}, ${(file.size / 1024).toFixed(2)} KB)`);
  }
  if (recent.length > 0) {
    console.log(
      `Kept ${recent.length} unused files that are uploading or younger than ${minUploadAgeMs / 3_600_000} hours (they may not be attached yet).`
    );
  }
  if (pending.length > 0) {
    console.log('Pending deletion retries:', pending.map(({ key }) => key).join(', '));
  }
  if (dryRun || candidates.length === 0) {
    if (listingError) throw listingError;
    return;
  }

  if (gracePeriodMs > 0) {
    console.log(
      `Deletion is permanent. Press Ctrl+C to cancel within ${gracePeriodMs / 1000} seconds.`
    );
    await new Promise((resolve) => setTimeout(resolve, gracePeriodMs));
  }

  let deleted = 0;
  let kept = 0;
  let failed = 0;
  for (let i = 0; i < candidates.length; i += CLAIM_GROUP_SIZE) {
    const group = candidates.slice(i, i + CLAIM_GROUP_SIZE);
    try {
      const result = await deleteUnreferencedStoredImages(
        db,
        storage,
        group,
        legacyEnglishReferences,
        { storageBatchSize: 10 }
      );
      deleted += result.deleted;
      kept += result.inUse.length;
    } catch (error) {
      failed += group.length;
      console.error('Deletion batch failed:', group, error);
    }
  }

  console.log(`Storage deleted ${deleted} files. Kept ${kept} that are in use.`);
  if (failed > 0)
    throw new Error(`Deletion batches failed for ${failed} candidates. Rerun to retry.`);
  if (listingError)
    throw new Error(
      'Listing UploadThing files failed; pending retries ran, unused files were not checked. Rerun to clean them.',
      { cause: listingError }
    );
}

async function main() {
  const [command, ...flags] = process.argv.slice(2);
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
