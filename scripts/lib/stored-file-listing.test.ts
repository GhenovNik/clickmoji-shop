import { describe, expect, it, vi } from 'vitest';
import {
  listAllStoredFiles,
  selectUnusedUploads,
  StoredFileListingIncomplete,
  type StoredFile,
} from './stored-file-listing';

function file(key: string, overrides: Partial<StoredFile> = {}): StoredFile {
  return {
    key,
    id: key,
    name: key,
    size: 1000,
    customId: null,
    status: 'Uploaded',
    uploadedAt: 0,
    ...overrides,
  };
}

const KEY = ['0123456', '789abcd', 'ef'].join('');

describe('listAllStoredFiles', () => {
  it('reads every page, advancing the offset by the files already read', async () => {
    const pages = [
      { files: [file('a'), file('b')], hasMore: true },
      { files: [file('c')], hasMore: true },
      { files: [file('d')], hasMore: false },
    ];
    const listFiles = vi.fn(async (_options: { offset: number }) => pages.shift()!);

    const files = await listAllStoredFiles({ listFiles } as never);

    expect(files.map(({ key }) => key)).toEqual(['a', 'b', 'c', 'd']);
    expect(listFiles.mock.calls.map(([options]) => options.offset)).toEqual([0, 2, 3]);
  });

  it('reports an incomplete listing when a page says more follow but carries none', async () => {
    const listFiles = vi.fn(async () => ({ files: [], hasMore: true }));

    const listing = listAllStoredFiles({ listFiles } as never);
    await expect(listing).rejects.toBeInstanceOf(StoredFileListingIncomplete);
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  it('accepts an empty first page that is final', async () => {
    const listFiles = vi.fn(async () => ({ files: [], hasMore: false }));
    await expect(listAllStoredFiles({ listFiles } as never)).resolves.toEqual([]);
  });

  it('rejects when a later page fails, so no partial list reaches the deletion', async () => {
    const listFiles = vi
      .fn()
      .mockResolvedValueOnce({ files: [file('a')], hasMore: true })
      .mockRejectedValueOnce(new Error('listing failed'));

    const listing = listAllStoredFiles({ listFiles } as never);
    await expect(listing).rejects.toBeInstanceOf(StoredFileListingIncomplete);
    await expect(listing).rejects.toMatchObject({ cause: new Error('listing failed') });
  });

  it('rejects a page that never answers, so a stalled listing cannot run forever', async () => {
    const listFiles = vi.fn(() => new Promise<never>(() => undefined));

    await expect(
      listAllStoredFiles({ listFiles } as never, { pageTimeoutMs: 10 })
    ).rejects.toBeInstanceOf(StoredFileListingIncomplete);
  });
});

describe('selectUnusedUploads', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const minAgeMs = 24 * 60 * 60 * 1000;
  const referenced = new Set(['used']);
  const referencesFile = (key: string) => referenced.has(key);

  it('claims only old, finished, unreferenced files, and keeps the rest with a reason', () => {
    const { unused, kept } = selectUnusedUploads(
      [
        file('used', { uploadedAt: 0 }),
        file(KEY, { uploadedAt: now - minAgeMs - 1 }),
        file(`${KEY}-fresh`, { uploadedAt: now - 60_000 }),
        file(`${KEY}-uploading`, { uploadedAt: 0, status: 'Uploading' }),
      ],
      referencesFile,
      { now, minAgeMs }
    );

    expect(unused.map(({ key }) => key)).toEqual([KEY]);
    expect(kept.map(({ file, reason }) => [file.key, reason])).toEqual([
      ['used', 'in-use'],
      [`${KEY}-fresh`, 'too-recent'],
      [`${KEY}-uploading`, 'upload-in-progress'],
    ]);
  });

  it('counts a file uploaded exactly at the cutoff as old enough', () => {
    const { unused, kept } = selectUnusedUploads(
      [file(KEY, { uploadedAt: now - minAgeMs })],
      referencesFile,
      { now, minAgeMs }
    );

    expect(unused.map(({ key }) => key)).toEqual([KEY]);
    expect(kept).toEqual([]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number])(
    'keeps a file whose upload time is not a valid timestamp (%s)',
    (uploadedAt) => {
      const { unused, kept } = selectUnusedUploads([file(KEY, { uploadedAt })], referencesFile, {
        now,
        minAgeMs,
      });
      expect(unused).toEqual([]);
      expect(kept[0]?.reason).toBe('invalid-upload-time');
    }
  );

  it('keeps a file whose status is not explicitly eligible', () => {
    const { unused, kept } = selectUnusedUploads(
      [
        file(`${KEY}-failed`, { status: 'Failed' }),
        file(`${KEY}-deleting`, { status: 'Deletion Pending' }),
        file(`${KEY}-unknown`, { status: 'Archived' as never }),
      ],
      referencesFile,
      { now, minAgeMs }
    );
    expect(unused).toEqual([]);
    expect(kept.map(({ reason }) => reason)).toEqual([
      'upload-failed-or-deleting',
      'upload-failed-or-deleting',
      'unrecognized-status',
    ]);
  });

  it('keeps a listed key that is not claimable, even when it is old and finished', () => {
    const { unused, kept } = selectUnusedUploads(
      [file('webp', { uploadedAt: 0 })],
      referencesFile,
      { now, minAgeMs }
    );
    expect(unused).toEqual([]);
    expect(kept[0]?.reason).toBe('key-not-claimable');
  });
});
