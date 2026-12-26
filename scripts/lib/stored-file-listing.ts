import type { UTApi } from 'uploadthing/server';
import { OperatorError } from '../../src/lib/operator-error';
import { isClaimableStoredFileKey } from '../../src/lib/services/stored-image-references';

// Listing and selection for the UploadThing cleanup (AGE-1472). Kept free of the database so the
// rules can be tested directly.

export type StoredFile = Awaited<ReturnType<UTApi['listFiles']>>['files'][number];

// A file uploaded this recently may not be attached yet. The emoji upload stores the picture before
// it records the library entry, and the category form uploads before it saves the category. Keep the
// window wide enough for either save; the upload's own `uploadedAt` (milliseconds) is the clock.
export const UNATTACHED_UPLOAD_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const LIST_PAGE_SIZE = 500;
const DEFAULT_LIST_PAGE_TIMEOUT_MS = 60_000;

// The listing did not finish: a page failed, timed out, or said there are more files and sent none.
// A partial list must never decide a deletion, so the caller only retries the pending keys.
export class StoredFileListingIncomplete extends OperatorError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StoredFileListingIncomplete';
  }
}

// Reads every page. `hasMore` says whether another page follows; the next offset is the count read
// so far. The whole list is read before anything is deleted, so deletions cannot shift a page.
export async function listAllStoredFiles(
  storage: Pick<UTApi, 'listFiles'>,
  { pageTimeoutMs = DEFAULT_LIST_PAGE_TIMEOUT_MS }: { pageTimeoutMs?: number } = {}
): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  for (;;) {
    const page = await withPageDeadline(
      storage.listFiles({ limit: LIST_PAGE_SIZE, offset: files.length }),
      pageTimeoutMs
    ).catch((cause: unknown) => {
      throw new StoredFileListingIncomplete(
        `UploadThing listing stopped at ${files.length} files`,
        { cause }
      );
    });
    if (!Array.isArray(page.files)) {
      throw new StoredFileListingIncomplete('UploadThing listing returned no file list');
    }
    files.push(...page.files);
    if (!page.hasMore) return files;
    // A page that says more follow but carries none cannot be told apart from a stalled listing.
    if (page.files.length === 0) {
      throw new StoredFileListingIncomplete(
        `UploadThing listing has more files after ${files.length} but returned an empty page`
      );
    }
  }
}

function withPageDeadline<T>(request: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
}

// Why a listed file is not claimed. Only a finished, valid, old enough file with a claimable key is
// selected; everything else is kept, and the reason is reported.
export type KeptReason =
  | 'in-use'
  | 'upload-in-progress'
  | 'upload-failed-or-deleting'
  | 'unrecognized-status'
  | 'invalid-upload-time'
  | 'too-recent'
  | 'key-not-claimable';

export type KeptFile = { file: StoredFile; reason: KeptReason };

// Splits the listed files into those a cleanup may claim and those it keeps. A file is claimed only
// when a stored URL does not name it, its status is `Uploaded`, its upload time is a valid millisecond
// timestamp at or before the cutoff, and its key is claimable. Anything else is kept, never deleted.
export function selectUnusedUploads(
  files: readonly StoredFile[],
  referencesFile: (key: string) => boolean,
  { now, minAgeMs }: { now: number; minAgeMs: number }
) {
  const cutoff = now - minAgeMs;
  const unused: StoredFile[] = [];
  const kept: KeptFile[] = [];
  for (const file of files) {
    if (referencesFile(file.key)) {
      kept.push({ file, reason: 'in-use' });
      continue;
    }
    const reason = keptReason(file, cutoff);
    if (reason) kept.push({ file, reason });
    else unused.push(file);
  }
  return { unused, kept };
}

function keptReason(file: StoredFile, cutoff: number): KeptReason | null {
  if (!isClaimableStoredFileKey(file.key)) return 'key-not-claimable';
  switch (file.status) {
    case 'Uploaded':
      break;
    case 'Uploading':
      return 'upload-in-progress';
    case 'Failed':
    case 'Deletion Pending':
      return 'upload-failed-or-deleting';
    default:
      return 'unrecognized-status';
  }
  if (typeof file.uploadedAt !== 'number' || !Number.isFinite(file.uploadedAt)) {
    return 'invalid-upload-time';
  }
  return file.uploadedAt <= cutoff ? null : 'too-recent';
}
