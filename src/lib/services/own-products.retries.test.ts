import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE } from '@/app/api/account/products/[productId]/route';
import { prisma } from '@/lib/prisma';
import { ListsChanged } from '@/lib/services/own-products';

// AGE-2090, FR-8: a deletion runs again after every known rollback, and the last one is «busy».

vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: vi.fn() } }));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: 'anna', isGuest: false } } }),
}));

const listsChanged = () => new ListsChanged();
const lockRefused = () => Object.assign(new Error('lock'), { code: 'P2034' });

const remove = async () => {
  const response = await DELETE(new Request('http://localhost/api/account/products/product1'), {
    params: Promise.resolve({ productId: 'product1' }),
  });
  return { status: response.status, code: (await response.json()).code };
};

describe('the attempts of a deletion', () => {
  const transaction = vi.mocked(prisma.$transaction);
  beforeEach(() => {
    transaction.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['the lists changed three times', [listsChanged, listsChanged, listsChanged]],
    ['a lock is refused three times', [lockRefused, lockRefused, lockRefused]],
    ['the lists, a lock, the lists', [listsChanged, lockRefused, listsChanged]],
    ['a lock, the lists, a lock', [lockRefused, listsChanged, lockRefused]],
  ])('answers 503 PRODUCT_BUSY when %s', async (_name, failures) => {
    for (const failure of failures) transaction.mockRejectedValueOnce(failure());
    expect(await remove()).toEqual({ status: 503, code: 'PRODUCT_BUSY' });
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('keeps an unknown error at 500 without a code and does not run again', async () => {
    transaction.mockRejectedValue(new Error('the connection is lost'));
    expect(await remove()).toEqual({ status: 500, code: undefined });
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
