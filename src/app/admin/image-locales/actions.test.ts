import { beforeEach, expect, it, vi } from 'vitest';

const { requireAdmin, updateMany, revalidatePath } = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  updateMany: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock('@/lib/auth-guards', () => ({ requireAdmin }));
vi.mock('@/lib/prisma', () => ({ prisma: { product: { updateMany } } }));
vi.mock('next/cache', () => ({ revalidatePath }));

import { markMainImage } from './actions';

const mark = (label = 'none', address = '/icons/icon-192.png') => {
  const form = new FormData();
  form.set('label', label);
  return markMainImage('almond', address, null, form);
};

beforeEach(() => {
  vi.resetAllMocks();
  requireAdmin.mockResolvedValue({ session: {} });
  updateMany.mockResolvedValue({ count: 1 });
});

it.each([
  [401, 'forbidden'],
  [503, 'unavailable'],
] as const)('fails closed before the write on status %s', async (status, result) => {
  requireAdmin.mockResolvedValue(new Response(null, { status }));
  expect(await mark()).toBe(result);
  expect(updateMany).not.toHaveBeenCalled();
});

it('allows only marking labels requested by the report', async () => {
  expect(await mark('es')).toBe('invalid');
  expect(updateMany).not.toHaveBeenCalled();
});

it.each([
  'https://other.example/f/picture.webp',
  'https://utfs.io/wrong/../f/picture.webp',
  '/api/products',
  '//utfs.io/f/picture.webp',
])('rejects marking the unpreviewable address %s before a write', async (address) => {
  expect(await mark('en', address)).toBe('invalid');
  expect(updateMany).not.toHaveBeenCalled();
});

it('matches the shown address and unlabelled state in the same write', async () => {
  expect(await mark('en')).toBeNull();
  expect(updateMany).toHaveBeenCalledWith({
    where: {
      id: 'almond',
      imageUrl: '/icons/icon-192.png',
      isGlobal: true,
      OR: [{ imageTextLocale: null }, { imageTextLocale: '' }],
    },
    data: { imageTextLocale: 'en' },
  });
  expect(revalidatePath).toHaveBeenCalledWith('/admin/image-locales');
});

it('returns a stale-form error if the write matched no row', async () => {
  updateMany.mockResolvedValue({ count: 0 });
  expect(await mark()).toBe('stale');
  expect(revalidatePath).not.toHaveBeenCalled();
});

it('reports failed writes without clearing the form', async () => {
  updateMany.mockRejectedValue(new Error('fixture write failed'));
  expect(await mark()).toBe('unavailable');
  expect(revalidatePath).not.toHaveBeenCalled();
});
