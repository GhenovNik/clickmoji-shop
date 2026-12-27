import type { UTApi } from 'uploadthing/server';
import { describe, expect, it, vi } from 'vitest';
import { OperatorError } from '@/lib/operator-error';
import { uploadNormalizedEmojiImage } from './emoji-upload';

const FOREIGN = 'text of the storage';

const uploadWith = (result: unknown) => {
  const utapi = { uploadFiles: vi.fn(async () => result) } as unknown as UTApi;
  return uploadNormalizedEmojiImage({ imageBuffer: Buffer.from('x'), productName: 'Milk', utapi });
};

// Scripts print an OperatorError in words after the database is open; anything else is only named.
describe('INV-2 a failed upload is told in our own words', () => {
  it.each([
    ['nothing came back', undefined, 'Failed to upload image to storage'],
    [
      'the storage refused',
      { data: null, error: { code: 'X', message: FOREIGN } },
      'Failed to upload image to storage',
    ],
    ['no address came back', { data: {}, error: null }, 'Upload succeeded but no URL returned'],
  ])('%s', async (_label, result, words) => {
    const error = await uploadWith(result).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OperatorError);
    expect((error as Error).message).toBe(words);
    expect((error as Error).cause).toBeUndefined();
  });

  it('refuses a legacy address even in ufsUrl', async () => {
    await expect(uploadWith({ data: { ufsUrl: 'https://utfs.io/f/a' } })).rejects.toThrow(
      OperatorError
    );
  });

  it('never falls back to the deprecated URL', async () => {
    await expect(uploadWith({ data: { url: 'https://utfs.io/f/a' } })).rejects.toThrow(
      OperatorError
    );
  });

  it('uses ufsUrl even when the old URL is present', async () => {
    const ufsUrl = 'https://3kv5vvupx6.ufs.sh/f/a';
    const stored = await uploadWith({ data: { url: 'https://utfs.io/f/a', ufsUrl }, error: null });
    expect(stored.imageUrl).toBe(ufsUrl);
    expect(stored.fileName).toMatch(/^ai-emoji-milk-\d+\.webp$/);
  });
});
