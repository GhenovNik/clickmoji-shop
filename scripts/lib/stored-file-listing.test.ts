import { describe, expect, it, vi } from 'vitest';
import { listAllStoredFiles, selectUnusedUploads, type StoredFile } from './stored-file-listing';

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

describe('listAllStoredFiles', () => {
  it('reads every page, advancing the offset by the files already read', async () => {
    const pages = [
      { files: [file('a'), file('b')], hasMore: true },
      { files: [file('c')], hasMore: true },
      { files: [file('d')], hasMore: false },
    ];
    const listFiles = vi.fn(async () => pages.shift()!);

    const files = await listAllStoredFiles({ listFiles } as never);

    expect(files.map(({ key }) => key)).toEqual(['a', 'b', 'c', 'd']);
    expect(listFiles.mock.calls.map(([options]) => (options as { offset: number }).offset)).toEqual(
      [0, 2, 3]
    );
  });

  it('stops on an empty page even when hasMore stays set', async () => {
    const listFiles = vi.fn(async () => ({ files: [], hasMore: true }));

    await expect(listAllStoredFiles({ listFiles } as never)).resolves.toEqual([]);
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  it('rejects when a later page fails, so no partial list reaches the deletion', async () => {
    const listFiles = vi
      .fn()
      .mockResolvedValueOnce({ files: [file('a')], hasMore: true })
      .mockRejectedValueOnce(new Error('listing failed'));

    await expect(listAllStoredFiles({ listFiles } as never)).rejects.toThrow('listing failed');
  });
});

describe('selectUnusedUploads', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const minAgeMs = 24 * 60 * 60 * 1000;
  const referenced = new Set(['used']);
  const referencesFile = (key: string) => referenced.has(key);

  it('claims only old, finished, unreferenced files', () => {
    const { unused, recent } = selectUnusedUploads(
      [
        file('used', { uploadedAt: 0 }),
        file('old', { uploadedAt: now - minAgeMs - 1 }),
        file('fresh', { uploadedAt: now - 60_000 }),
        file('in-progress', { uploadedAt: 0, status: 'Uploading' }),
      ],
      referencesFile,
      { now, minAgeMs }
    );

    expect(unused.map(({ key }) => key)).toEqual(['old']);
    expect(recent.map(({ key }) => key)).toEqual(['fresh', 'in-progress']);
  });

  it('counts a file uploaded exactly at the cutoff as old enough', () => {
    const { unused, recent } = selectUnusedUploads(
      [file('edge', { uploadedAt: now - minAgeMs })],
      referencesFile,
      { now, minAgeMs }
    );

    expect(unused.map(({ key }) => key)).toEqual(['edge']);
    expect(recent).toEqual([]);
  });
});
