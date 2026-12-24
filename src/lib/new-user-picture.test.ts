// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-2111: the picture that each of the four places gives to the user it creates, and what the
// promotion of a guest does with it. PostgreSQL: src/app/api/account/avatar.integration.test.ts.

type Row = Record<string, unknown> & { id: string };
const db = vi.hoisted(() => {
  process.env.GOOGLE_CLIENT_ID = 'fixture-client';
  process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
  process.env.AUTH_SECRET = 'fixture-auth-secret';
  return { rows: [] as Row[] };
});

vi.mock('@/lib/prisma', () => {
  const matches = (row: Row, where: object) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const find = async ({ where }: { where: object }) =>
    db.rows.find((row) => matches(row, where)) ?? null;
  const prisma = {
    user: {
      findUnique: find,
      findUniqueOrThrow: find,
      create: async ({ data }: { data: object }) => {
        const row = { role: 'USER', isGuest: false, ...data, id: `row-${db.rows.length}` };
        db.rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: object; data: object }) => {
        const rows = db.rows.filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
    },
    list: { createMany: async () => ({ count: 5 }) },
    $queryRaw: async () => [],
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  };
  return { prisma };
});
vi.mock('@/lib/email', () => ({
  isEmailVerificationRequired: () => false,
  sendVerificationEmail: vi.fn(),
}));
vi.mock('@/lib/auth-guards', () => ({ requireAdmin: async () => ({}) }));
vi.mock('@/lib/guest-activity', () => ({ recordGuestActivity: async () => true }));
vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  readGuestIdFromRequestScope: async () => null,
  recordFunnelEvent: async () => undefined,
  recordGuestPromotionEvent: async () => undefined,
  recordGuestStartVisit: async () => undefined,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock('next-auth', () => ({ getServerSession: async () => null }));

import { POST as register } from '@/app/api/auth/register/route';
import { POST as startGuest } from '@/app/api/auth/guest/route';
import { POST as createByAdmin } from '@/app/api/users/route';
import { authOptions } from './auth';
import { AVATAR_KEYS, avatarPath } from './avatars';
import { promoteGuestAccount, upgradeGuestWithGoogle } from './guest-promotion';

const GOOGLE_PICTURE = 'https://lh3.example.test/photo.png';
const email = 'new@example.test';
const post = (route: (request: Request) => Promise<Response>, body: object) =>
  route(new Request('http://localhost/api', { method: 'POST', body: JSON.stringify(body) }));
const googleSignIn = (image: string | null) =>
  authOptions.callbacks!.signIn!({
    user: { id: 'sub', email, name: 'New', image },
    account: { provider: 'google', type: 'oauth', providerAccountId: 'sub' },
    profile: { email, email_verified: true },
  } as never);

beforeEach(() => {
  db.rows = [];
});

describe('a created user has a random character', () => {
  it.each([
    ['registration', () => post(register, { email, password: 'password1', image: 'x' })],
    ['the start of a guest', () => post(startGuest, { image: 'x' })],
    ['the administrator', () => post(createByAdmin, { email, password: 'password1', image: 'x' })],
    ['Google without a picture', () => googleSignIn(null)],
  ])('from %s', async (_title, create) => {
    // The last character: a constant or an ignored random number would give another one.
    for (const [value, key] of [
      [0.999, 'toast'],
      [0, 'apple'],
    ] as const) {
      vi.spyOn(Math, 'random').mockReturnValue(value);
      db.rows = [];
      await create();
      vi.restoreAllMocks();
      expect(db.rows.map((row) => row.image)).toEqual([avatarPath(key)]);
    }
    expect(AVATAR_KEYS).toHaveLength(12);
  });

  it('unless Google supplies a picture', async () => {
    await googleSignIn(GOOGLE_PICTURE);
    expect(db.rows.map((row) => row.image)).toEqual([GOOGLE_PICTURE]);
  });

  it('and a later sign-in with Google writes nothing', async () => {
    db.rows = [{ id: 'old', googleSubject: 'sub', email, image: null, role: 'USER' }];
    await googleSignIn(GOOGLE_PICTURE);
    expect(db.rows).toEqual([
      { id: 'old', googleSubject: 'sub', email, image: null, role: 'USER' },
    ]);
  });
});

describe('a guest who becomes an account', () => {
  const kept = avatarPath('grapes');
  const byGoogle = (image: string | null) =>
    upgradeGuestWithGoogle({
      guest: { kind: 'guest', userId: 'g', guestId: null },
      email,
      googleSubject: 'sub',
      emailVerified: true,
      name: 'New',
      image,
    });
  const byEmail = () =>
    promoteGuestAccount({
      userId: 'g',
      guestId: null,
      email,
      passwordHash: 'hash',
      name: 'New',
      emailVerified: null,
    });

  it.each([
    ['by email keeps the character', byEmail, kept, kept],
    ['by Google without a picture keeps it', () => byGoogle(null), kept, kept],
    ['by Google with an empty picture keeps it', () => byGoogle(''), kept, kept],
    [
      'by Google with a picture gets this one',
      () => byGoogle(GOOGLE_PICTURE),
      kept,
      GOOGLE_PICTURE,
    ],
    ['without a character does not get a stored one', () => byGoogle(null), null, null],
  ])('%s', async (_title, promote, before, after) => {
    db.rows = [{ id: 'g', isGuest: true, image: before }];
    expect((await promote()).status).toBe('promoted');
    expect(db.rows[0]).toMatchObject({ isGuest: false, email, image: after });
  });
});
