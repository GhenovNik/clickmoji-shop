import type { UTApi } from 'uploadthing/server';

// Listing and selection for the UploadThing cleanup (AGE-1472). Kept free of the database so the
// rules can be tested directly.

export type StoredFile = Awaited<ReturnType<UTApi['listFiles']>>['files'][number];

// A file uploaded this recently may not be attached yet. The emoji upload stores the picture before
// it records the library entry, and the category form uploads before it saves the category. Keep the
// window wide enough for either save; the upload's own `uploadedAt` (milliseconds) is the clock.
export const UNATTACHED_UPLOAD_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const LIST_PAGE_SIZE = 500;

// Reads every page. `hasMore` says whether another page follows; the next offset is the count read
// so far. The whole list is read before anything is deleted, so deletions cannot shift a page.
export async function listAllStoredFiles(storage: Pick<UTApi, 'listFiles'>): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  for (;;) {
    const page = await storage.listFiles({ limit: LIST_PAGE_SIZE, offset: files.length });
    files.push(...page.files);
    if (!page.hasMore || page.files.length === 0) return files;
  }
}

// Splits the unreferenced files into those a cleanup may claim and those it must keep for now:
// an upload still in progress, or one younger than the minimum age.
export function selectUnusedUploads(
  files: readonly StoredFile[],
  referencesFile: (key: string) => boolean,
  { now, minAgeMs }: { now: number; minAgeMs: number }
) {
  const cutoff = now - minAgeMs;
  const unused: StoredFile[] = [];
  const recent: StoredFile[] = [];
  for (const file of files) {
    if (referencesFile(file.key)) continue;
    if (file.status === 'Uploading' || file.uploadedAt > cutoff) {
      recent.push(file);
    } else {
      unused.push(file);
    }
  }
  return { unused, recent };
}
