// @vitest-environment node
import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';

// AGE-2111: the path of an own photo has its token, so it is only in the profile of its owner.
const IMAGE = `/api/account/photo/${'t'.repeat(43)}`;
const db = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  update: vi.fn(),
  deletePhoto: vi.fn(),
}));
vi.mock('@/lib/prisma', () => {
  const none = { findMany: async () => [] };
  const prisma = {
    user: {
      findUnique: async () => db.row,
      findMany: async () => [{ ...db.row, lists: [] }],
      update: db.update,
      count: async () => 1,
    },
    userAvatarPhoto: { deleteMany: db.deletePhoto },
    list: none,
    listHistory: none,
    favorite: none,
    variantFavorite: none,
    product: none,
    productVariant: none,
    $queryRaw: async () => [db.row],
    $transaction: async (work: unknown) =>
      Array.isArray(work) ? Promise.all(work) : (work as (tx: unknown) => unknown)(prisma),
  };
  return { prisma };
});
vi.mock('@/lib/auth-guards', () => ({ requireAdmin: async () => ({}) }));
vi.mock('@/lib/email', () => ({ isEmailVerificationRequired: () => false }));
vi.mock('bcryptjs', () => ({ default: { compare: async () => true } }));

import { PUT } from '@/app/api/users/[userId]/route';
import { GET } from '@/app/api/users/route';
import { exportAccountData, getAccountProfile } from './account';
import { authOptions } from './auth';
import { imageWithoutPhoto, isPhotoPath, photoPath } from './avatars';

const put = (body: object) =>
  PUT(new Request('http://localhost/api/users/a', { method: 'PUT', body: JSON.stringify(body) }), {
    params: Promise.resolve({ userId: 'a' }),
  });
const answers: [string, () => Promise<unknown>][] = [
  ['the list of an administrator', async () => (await (await GET()).json())[0]],
  ['the change by an administrator', async () => (await put({ name: 'New' })).json()],
  ['the export', async () => (await exportAccountData('a'))?.profile],
  [
    'the sign-in, which fills the session',
    async () => {
      const provider = authOptions.providers[0] as unknown as {
        options: { authorize: (input: object) => Promise<unknown> };
      };
      return provider.options.authorize({ email: 'a@example.test', password: 'password1' });
    },
  ],
];

beforeEach(() => {
  db.row = { id: 'a', email: 'a@example.test', password: 'hash', role: 'USER', isGuest: false };
  db.update.mockReset().mockImplementation(async () => db.row);
  db.deletePhoto.mockReset();
});

it.each(answers)('%s has no path of a photo, and other pictures stay', async (_title, answer) => {
  db.row.image = IMAGE;
  expect(await answer()).toMatchObject({ id: 'a', image: null });
  expect(JSON.stringify(await answer())).not.toContain('photo');
  db.row.image = '/avatars/egg.webp';
  expect(await answer()).toMatchObject({ image: '/avatars/egg.webp' });
});

it('the owner gets it in the profile', async () => {
  db.row.image = IMAGE;
  expect(await getAccountProfile('a')).toMatchObject({ image: IMAGE });
});

it('an administrator cannot store one, and another picture removes the photo', async () => {
  for (const image of [IMAGE, `https://clickmoji.example${IMAGE}`])
    expect((await put({ image })).status).toBe(400);
  expect(db.update).not.toHaveBeenCalled();
  expect((await put({ name: 'New' })).status).toBe(200);
  expect(db.deletePhoto).not.toHaveBeenCalled();
  for (const image of [null, '/avatars/egg.webp']) expect((await put({ image })).status).toBe(200);
  expect(db.deletePhoto.mock.calls).toEqual(Array(2).fill([{ where: { userId: 'a' } }]));
});

it('knows the path of a photo', () => {
  expect(isPhotoPath(IMAGE)).toBe(true);
  for (const other of [null, undefined, '', '/avatars/egg.webp', 'https://lh3.example/photo/a'])
    expect(isPhotoPath(other)).toBe(false);
  expect(imageWithoutPhoto(undefined)).toBeNull();
});

it('the check of a backup looks for the same path', () => {
  const sql = readFileSync('scripts/backup/container/photo-references.sql', 'utf8');
  const paths = [...sql.matchAll(/''(\/[^']*)''/g)].map(([, path]) => path);
  expect(paths).toEqual([photoPath(''), photoPath('')]);
});
