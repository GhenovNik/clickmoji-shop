// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { acceptPictures, emptyPictureAccount } from './picture-account';

// Raw SQL is not seen by the guard of the Prisma client, so these helpers ask for themselves.
it.each([
  ['emptyPictureAccount', emptyPictureAccount],
  ['acceptPictures', acceptPictures],
])('%s changes nothing in a database that the file has not made', async (_name, change) => {
  const db = {
    $queryRaw: vi.fn(async () => [{ name: 'own_fixture_0a1b2c3d_0_test' }]),
    $executeRaw: vi.fn(async () => 0),
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
  };
  const changed = Promise.resolve(change(db as unknown as PrismaClient));
  await expect(changed).rejects.toThrow('changes only a database that this test file has made');
  expect(db.$executeRaw).not.toHaveBeenCalled();
});
