// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import type { Account, NextAuthOptions } from 'next-auth';
import { encode } from 'next-auth/jwt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-2098, INV-2: some errors leave our code, and others print them. NextAuth writes the text and the
// stack of what a callback throws, and puts the text into the address of its error page. Next prints
// what a page, a route or the proxy does not catch. The real NextAuth runs here over a database that
// fails, with a marker in every part of its error.

const MARKER = `synthetic-${randomBytes(12).toString('hex')}`;
const SECRET = 'synthetic-secret-of-the-test';

const world = vi.hoisted(() => {
  process.env.GOOGLE_CLIENT_ID = 'synthetic';
  process.env.GOOGLE_CLIENT_SECRET = 'synthetic';
  process.env.NEXTAUTH_URL = 'http://localhost:3000';
  process.env.AUTH_SECRET = 'synthetic-secret-of-the-test';
  return {
    cookies: new Map<string, string>(),
    failure: (() => undefined) as () => unknown,
    /** Answers of the first queries, in order. The next query is refused. */
    answers: [] as unknown[],
  };
});

const requestCookies = () => ({
  get: (name: string) => {
    const value = world.cookies.get(name);
    return value === undefined ? undefined : { name, value };
  },
  getAll: () => [...world.cookies].map(([name, value]) => ({ name, value })),
});
vi.mock('next/headers', () => ({
  cookies: async () => requestCookies(),
  headers: async () => new Headers(),
}));
vi.mock('@/lib/prisma', () => {
  const refuse = async () => {
    if (world.answers.length) return world.answers.shift();
    throw world.failure();
  };
  return {
    prisma: new Proxy(
      {},
      {
        get: (_target, name) =>
          String(name).startsWith('$') ? refuse : new Proxy({}, { get: () => refuse }),
      }
    ),
  };
});
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }),
}));

// NextAuth loads next/headers with require(), which vi.mock does not reach.
const nextHeaders = createRequire(import.meta.url)('next/headers');
for (const [name, value] of Object.entries({
  cookies: async () => requestCookies(),
  headers: async () => new Headers(),
})) {
  Object.defineProperty(nextHeaders, name, { value, configurable: true, writable: true });
}

const { authOptions, googleLinkAuthOptions, guestUpgradeAuthOptions } = await import('@/lib/auth');
const { GET, POST } = await import('@/app/api/auth/[...nextauth]/route');

const seconds = () => Math.floor(Date.now() / 1000);
const session = (more: object = {}) =>
  encode({
    secret: SECRET,
    token: {
      id: 'u1',
      sub: 'u1',
      role: 'USER',
      sessionId: 's1',
      sessionIssuedAt: seconds(),
      ...more,
    },
  });

let written: string[];
const all = () => written.join('\n');

beforeEach(() => {
  world.cookies.clear();
  world.answers = [];
  world.failure = () => {
    const error = new Prisma.PrismaClientKnownRequestError(MARKER, {
      code: 'P2010',
      clientVersion: 'test',
      meta: { message: MARKER },
    });
    error.cause = new Error(MARKER);
    return error;
  };
  written = [];
  for (const method of Object.keys(console) as (keyof Console)[]) {
    if (typeof console[method] !== 'function' || method === ('Console' as string)) continue;
    vi.spyOn(console, method as 'error').mockImplementation((...parts: unknown[]) => {
      written.push(inspect(parts, { depth: Infinity, showHidden: true }));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const context = (...nextauth: string[]) => ({ params: Promise.resolve({ nextauth }) });

/** What Next would print of an error that leaves our code: all of it. */
const thrownBy = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    return inspect(error, { depth: Infinity, showHidden: true });
  }
  throw new Error('nothing was thrown');
};

describe('NextAuth (AGE-2098, INV-2)', () => {
  it('writes only the code and the class when the session cannot be read', async () => {
    world.cookies.set('next-auth.session-token', await session());
    const response = await GET(
      new NextRequest('http://localhost:3000/api/auth/session'),
      context('session')
    );
    expect(await response.json()).toEqual({});
    expect(all()).toContain('JWT_SESSION_ERROR');
    expect(all()).toContain('P2010');
    expect(all()).not.toContain(MARKER);
  });

  it('puts no text of the database into the address after a password', async () => {
    const csrf = await GET(new NextRequest('http://localhost:3000/api/auth/csrf'), context('csrf'));
    const { csrfToken } = await csrf.json();
    const cookie = csrf.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .find((line) => line.startsWith('next-auth.csrf-token='));
    world.cookies.set(
      'next-auth.csrf-token',
      decodeURIComponent(String(cookie).slice('next-auth.csrf-token='.length))
    );
    const response = await POST(
      new NextRequest('http://localhost:3000/api/auth/callback/credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          csrfToken,
          email: 'a@example.test',
          password: 'synthetic-password',
          json: 'true',
        }),
      }),
      context('callback', 'credentials')
    );
    const { url } = await response.json();
    expect(response.status).toBe(401);
    expect(new URL(url).searchParams.get('error')).toBe('Sign-in failed');
    expect(url).not.toContain(MARKER);
    expect(all()).toContain('P2010');
    expect(all()).not.toContain(MARKER);
  });

  const account = { provider: 'google', providerAccountId: 'g1' } as Account;
  const profile = { email: 'a@example.test', email_verified: true };
  const link = { userId: 'u1', sessionId: 's1', createdAt: new Date() };
  const ordinary = () => authOptions;
  const linking = () => googleLinkAuthOptions(false, link)!;
  it.each<[string, () => NextAuthOptions, unknown[]]>([
    ['an ordinary sign-in, by the identity', ordinary, []],
    ['an ordinary sign-in, by the email', ordinary, [null]],
    ['the creation of an account', ordinary, [null, []]],
    ['the link, reading the account', linking, []],
    ['the link, writing the identity', linking, [{ email: profile.email }]],
  ])(
    'throws no text of the database out of %s, through Google',
    async (_name, options, answers) => {
      world.answers = [...answers];
      const signIn = options().callbacks!.signIn!;
      const thrown = await thrownBy(() =>
        signIn({ user: { id: 'g1', role: 'USER' }, account, profile })
      );
      expect(world.answers).toEqual([]);
      expect(thrown).not.toContain(MARKER);
      expect(all()).toContain('P2010');
      expect(all()).not.toContain(MARKER);
    }
  );

  const guest = { id: 'u1', isGuest: true, createdAt: new Date(0) };
  it.each<[string, unknown[]]>([
    ['reading the guest', []],
    ['looking for the identity', [guest]],
    ['looking for the email', [guest, null]],
    ['the promotion', [guest, null, []]],
  ])('throws no text of the database out of the upgrade of a guest: %s', async (_name, answers) => {
    const { mintGuestUpgradeIntent } = await import('@/lib/guest-promotion');
    const { GUEST_UPGRADE_INTENT_COOKIE } = await import('@/lib/guest-upgrade-intent');
    world.cookies.set(GUEST_UPGRADE_INTENT_COOKIE, await mintGuestUpgradeIntent('u1', 'state'));
    world.cookies.set('next-auth.session-token', await session({ isGuest: true }));
    world.answers = [...answers];
    const signIn = guestUpgradeAuthOptions(false)!.callbacks!.signIn!;
    const thrown = await thrownBy(() =>
      signIn({ user: { id: 'g1', role: 'USER' }, account, profile })
    );
    expect(world.answers).toEqual([]);
    expect(thrown).not.toContain(MARKER);
    expect(all()).toContain('P2010');
    expect(all()).not.toContain(MARKER);
  });

  it.each([
    ['a new session after Google', { user: { id: 'u1' }, account, token: {} }],
    [
      'the session of a request',
      { token: { id: 'u1', sub: 'u1', sessionId: 's1', sessionIssuedAt: seconds() } },
    ],
  ])('throws no text of the database out of %s', async (_name, input) => {
    const jwt = authOptions.callbacks!.jwt!;
    const thrown = await thrownBy(() => jwt(input as unknown as Parameters<typeof jwt>[0]));
    expect(thrown).not.toContain(MARKER);
    expect(all()).toContain('P2010');
    expect(all()).not.toContain(MARKER);
  });

  it.each([
    ['an error', () => world.failure()],
    ['an error with the name of the provider', () => ({ error: world.failure(), providerId: 'g' })],
    ['a report of a browser', () => ({ message: MARKER, stack: MARKER, client: true })],
    ['nothing', () => undefined],
  ])('writes the code of NextAuth and no text for %s', (_name, metadata) => {
    authOptions.logger!.error!('OAUTH_CALLBACK_ERROR', metadata() as Error);
    expect(written).toHaveLength(1);
    expect(all()).toContain('OAUTH_CALLBACK_ERROR');
    expect(all()).not.toContain(MARKER);
  });

  it('takes no text of a browser for a code', () => {
    authOptions.logger!.error!(`${MARKER} text`, new Error('x'));
    expect(all()).not.toContain(MARKER);
  });
});

describe('what Next prints (AGE-2098, INV-2)', () => {
  const check = async (run: () => unknown) => {
    expect(await thrownBy(run)).not.toContain(MARKER);
    expect(all()).toContain('P2010');
    expect(all()).not.toContain(MARKER);
  };

  it('the proxy', async () => {
    const { default: proxy } = await import('@/proxy');
    const request = new NextRequest('http://localhost:3000/lists', {
      headers: { cookie: `next-auth.session-token=${await session()}` },
    });
    await check(() => proxy(request));
  });

  it('a route that asks who is there before its own handler', async () => {
    const { POST: create } = await import('@/app/api/products/smart-create/route');
    world.cookies.set('next-auth.session-token', await session());
    // The session itself cannot be read, so the person is signed out.
    const response = await create(new Request('http://localhost:3000/', { method: 'POST' }));
    expect(response.status).toBe(401);
    expect(all()).not.toContain(MARKER);
  });

  it('the start of an upgrade of a guest', async () => {
    const { POST: start } = await import('@/app/api/auth/guest-upgrade/route');
    const cookie = `next-auth.session-token=${await session({ isGuest: true })}`;
    await check(() =>
      start(new Request('http://localhost:3000/', { method: 'POST', headers: { cookie } }))
    );
  });
});
