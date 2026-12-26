// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { useDisposableDatabase } from '@/test/own-database';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { AVATAR_KEYS, avatarPath, currentAvatar } from '@/lib/avatars';

// AGE-2111 on PostgreSQL: the picture of a user from its creation to its change. The routes, the
// guard, the callbacks of next-auth, the promotion of a guest and the database are real; replaced
// are the cookie store of Next.js, the letters and the rate limit.
const url = process.env.INTEGRATION_DATABASE_URL;
const SECRET = 'fixture-avatar-secret';
const SESSION_COOKIE = 'next-auth.session-token';
const GOOGLE_PICTURE = 'https://lh3.example.test/photo.png';
const paths = AVATAR_KEYS.map(avatarPath);

const jar = vi.hoisted(() => new Map<string, string>());
const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
const request = vi.hoisted(() => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  }),
  headers: async () => new Headers({ host: 'localhost' }),
}));
vi.mock('next/headers', () => request);
// next-auth loads the same module with require(), which vi.mock does not reach.
const nextHeaders = createRequire(import.meta.url)('next/headers') as typeof request;
const original = { ...nextHeaders };
const replaceForNextAuth = (functions: object) =>
  Object.entries(functions).forEach(([name, value]) =>
    Object.defineProperty(nextHeaders, name, { value, configurable: true, writable: true })
  );

vi.mock('@/lib/email', () => ({
  isEmailVerificationRequired: () => false,
  sendVerificationEmail: vi.fn(),
}));
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-security')>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: 0 }),
}));

type Route = (request: Request) => Promise<Response>;

describe.skipIf(!url)('the picture of a user on PostgreSQL', () => {
  const run = randomUUID();
  let db: PrismaClient;
  let account: { GET: Route; PATCH: Route };
  let register: Route;
  let startGuest: Route;
  let createByAdmin: Route;
  let options: typeof import('@/lib/auth').authOptions;
  let upgradeOptions: typeof import('@/lib/auth').guestUpgradeAuthOptions;
  let promotion: typeof import('@/lib/guest-promotion');
  let encode: typeof import('next-auth/jwt').encode;
  let decode: typeof import('next-auth/jwt').decode;

  const address = () => `${randomUUID()}-${run}@example.test`;
  const call = (route: Route, method: string, body?: object) =>
    route(
      new Request('http://localhost/api', {
        method,
        headers: { cookie: cookieHeader() },
        body: body && JSON.stringify(body),
      })
    );
  const patch = (body: object) => call(account.PATCH, 'PATCH', body);
  const row = (id: string) => db.user.findUniqueOrThrow({ where: { id } });
  const byEmail = (email: string) => db.user.findUniqueOrThrow({ where: { email } });

  /** Holds the session of an account, with the claims that the application itself writes. */
  async function hold(user: { id: string; email: string }) {
    const { id, email } = user;
    const sessionIssuedAt = Math.floor(Date.now() / 1000) + 1;
    const token = { id, email, sub: id, role: 'USER', isGuest: false, sessionIssuedAt };
    jar.set(SESSION_COOKIE, await encode({ token, secret: SECRET, maxAge: 600 }));
  }
  const add = (data: object = {}) =>
    db.user.create({ data: { email: address(), name: 'Old', ...data } });

  async function guest() {
    const response = await call(startGuest, 'POST');
    expect(response.status).toBe(201);
    jar.set(SESSION_COOKIE, response.headers.get('set-cookie')!.match(/session-token=([^;]+)/)![1]);
    const { user } = (await response.json()) as { user: { id: string } };
    return row(user.id);
  }

  /** What next-auth does with an answer of Google: the callback, then the first token. */
  async function google(
    email: string,
    image: string | null,
    { sub = randomUUID() as string, upgrade = false } = {}
  ) {
    const user = { id: sub, email, name: 'Google name', image };
    const provider = { provider: 'google', type: 'oauth', providerAccountId: sub };
    const profile = { sub, email, email_verified: true };
    const { signIn } = (upgrade ? upgradeOptions(false)! : options).callbacks!;
    expect(await signIn!({ user, account: provider, profile } as never)).toBe(true);
    await options.callbacks!.jwt!({ token: {}, user, account: provider } as never);
  }

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    await createDatabase(url);
    replaceForNextAuth(request);
    vi.stubEnv('AUTH_SECRET', SECRET);
    vi.stubEnv('NEXTAUTH_SECRET', SECRET);
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost');
    vi.stubEnv('GOOGLE_CLIENT_ID', 'fixture-client');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'fixture-secret');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    account = await import('./route');
    ({ POST: register } = await import('@/app/api/auth/register/route'));
    ({ POST: startGuest } = await import('@/app/api/auth/guest/route'));
    ({ POST: createByAdmin } = await import('@/app/api/users/route'));
    ({ authOptions: options, guestUpgradeAuthOptions: upgradeOptions } =
      await import('@/lib/auth'));
    promotion = await import('@/lib/guest-promotion');
    ({ encode, decode } = await import('next-auth/jwt'));
  });
  beforeEach(() => jar.clear());
  afterAll(async () => {
    await cleanUp({
      headers: () => replaceForNextAuth({ cookies: original.cookies, headers: original.headers }),
      db: () => db?.$disconnect(),
      environment: () => vi.unstubAllEnvs(),
    });
  });

  describe('a new user', () => {
    it('has a character from registration, the administrator and Google without a picture', async () => {
      const [registered, created, signed] = [address(), address(), address()];
      const password = 'password1';
      expect((await call(register, 'POST', { email: registered, password })).status).toBe(201);
      await google(signed, null);
      const admin = await add({ role: 'ADMIN' });
      vi.stubEnv('ADMIN_OWNER_ID', admin.id);
      await hold(admin);
      expect((await call(createByAdmin, 'POST', { email: created, password })).status).toBe(200);
      for (const email of [registered, created, signed])
        expect(paths).toContain((await byEmail(email)).image);
    });

    it('has the picture of Google, and a later sign-in does not replace it', async () => {
      const email = address();
      const sub = randomUUID();
      await google(email, GOOGLE_PICTURE, { sub });
      const created = await byEmail(email);
      expect(created.image).toBe(GOOGLE_PICTURE);
      await google(email, null, { sub });
      await google(email, 'https://lh3.example.test/other.png', { sub });
      expect(await byEmail(email)).toEqual(created);
    });
  });

  describe('a guest who becomes an account', () => {
    it('keeps the character by email', async () => {
      const before = await guest();
      expect(paths).toContain(before.image);
      const email = address();
      expect((await call(register, 'POST', { email, password: 'password1' })).status).toBe(201);
      expect(await row(before.id)).toMatchObject({ email, isGuest: false, image: before.image });
    });

    it.each([
      ['without a picture keeps it', null],
      ['with a picture takes the picture', GOOGLE_PICTURE],
    ])('by Google %s', async (_title, image) => {
      const before = await guest();
      const email = address();
      jar.set(
        'clickmoji_guest_upgrade',
        await promotion.mintGuestUpgradeIntent(before.id, 'state')
      );
      await google(email, image, { upgrade: true });
      const expected = { email, isGuest: false, image: image ?? before.image };
      expect(await row(before.id)).toMatchObject(expected);
    });
  });

  it('an old row without a picture stays as it is after a sign-in and two visits', async () => {
    const { hash } = (await import('bcryptjs')).default;
    const old = await add({ password: await hash('password1', 4), emailVerified: new Date() });
    const credentials = options.providers.find(({ id }) => id === 'credentials') as unknown as {
      options: { authorize: (input: object) => Promise<object | null> };
    };
    const user = await credentials.options.authorize({ email: old.email, password: 'password1' });
    expect(user).toMatchObject({ id: old.id });
    const { jwt } = options.callbacks!;
    const issued = await jwt!({ token: {}, user } as never);
    const cookie = await encode({ token: issued, secret: SECRET, maxAge: 600 });
    jar.set(SESSION_COOKIE, cookie);
    // The refresh of the session, as every page asks for it.
    await jwt!({ token: await decode({ token: cookie, secret: SECRET }) } as never);

    const shown: unknown[] = [];
    for (let visit = 0; visit < 2; visit += 1) {
      const response = await call(account.GET, 'GET');
      expect(response.status).toBe(200);
      const { user: profile } = (await response.json()) as { user: { id: string; image: null } };
      expect(profile).toMatchObject({ id: old.id, image: null });
      shown.push(currentAvatar(profile.id, profile.image));
    }
    expect(AVATAR_KEYS).toContain(shown[0]);
    expect(shown[1]).toBe(shown[0]);
    // The whole row, with its `updatedAt`: nothing was written.
    expect(await row(old.id)).toEqual(old);
  });

  it('a stored picture of Google stays after a change of the name', async () => {
    const user = await add({ image: GOOGLE_PICTURE });
    await hold(user);
    expect((await patch({ name: 'New' })).status).toBe(200);
    expect(await row(user.id)).toMatchObject({ name: 'New', image: GOOGLE_PICTURE });
  });

  it('the own choice replaces it, also together with a name, in the own row only', async () => {
    const [user, other] = [await add({ image: GOOGLE_PICTURE }), await add()];
    await hold(user);
    expect((await patch({ avatar: 'egg', id: other.id, userId: other.id })).status).toBe(200);
    expect(await row(user.id)).toMatchObject({ name: 'Old', image: '/avatars/egg.webp' });
    expect((await patch({ avatar: 'milk', name: 'New' })).status).toBe(200);
    expect(await row(user.id)).toMatchObject({ name: 'New', image: '/avatars/milk.webp' });
    expect(await row(other.id)).toEqual(other);
  });

  it.each([
    ['an address', { avatar: 'https://example.com/x.png' }],
    ['the path of a character', { avatar: '/avatars/egg.webp' }],
    ['an unknown key next to a good name', { avatar: 'pear', name: 'New' }],
    ['null next to a good name', { avatar: null, name: 'New' }],
    ['a good key next to a bad name', { avatar: 'egg', name: '' }],
    ['the name of the column', { image: '/avatars/egg.webp' }],
  ])('refuses %s and changes nothing', async (_title, body) => {
    const user = await add({ image: GOOGLE_PICTURE });
    await hold(user);
    expect((await patch(body)).status).toBe(400);
    expect(await row(user.id)).toEqual(user);
  });

  it('refuses a guest and a signed-out caller', async () => {
    const before = await guest();
    expect((await patch({ avatar: 'egg' })).status).toBe(403);
    jar.clear();
    expect((await patch({ avatar: 'egg' })).status).toBe(401);
    expect((await row(before.id)).image).toBe(before.image);
  });
});
