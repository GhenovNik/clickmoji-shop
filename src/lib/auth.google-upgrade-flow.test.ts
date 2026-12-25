// @vitest-environment node
//
// Ordinary Google sign-in and the explicit guest upgrade (AGE-1667), run through the real route
// handlers (src/app/api/auth/[...nextauth]/route.ts, src/app/api/auth/guest-upgrade/route.ts) and the
// installed NextAuth: its real state, PKCE and round-trip cookies, its real callback and session
// handling. Both flows use the one `google` provider and redirect URI. Doubles stand in only for
// what is outside the process: Google's token and profile endpoints (network), the database (an
// in-memory table with the same conditional-update semantics) and the request's cookie store.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';
import { decode, encode } from 'next-auth/jwt';

const world = vi.hoisted(() => {
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
  process.env.AUTH_SECRET = 'test-secret-for-google-upgrade-flow';
  process.env.NEXTAUTH_URL = 'http://localhost:3000';
  return {
    cookieHeader: '',
    headers: new Headers(),
    requestCookieStore: null as null | (() => unknown),
    users: new Map<string, Record<string, unknown>>(),
    requests: new Map<string, { email: string; token: string; expiresAt: Date }>(),
    /** The profile Google returns for the next callback (set per test). */
    profile: null as null | { sub: string; email: string; email_verified: boolean; name: string },
    /** PKCE challenge of each authorization request, by its state, as Google would hold it. */
    challenges: new Map<string, string>(),
  };
});

/** Like next/headers cookies(): values are decoded (NextAuth stores its callback URL percent-encoded). */
function requestCookieStore() {
  const jar = new Map<string, string>();
  for (const part of world.cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) jar.set(part.slice(0, eq).trim(), decodeURIComponent(part.slice(eq + 1).trim()));
  }
  return {
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  };
}

vi.mock('next/headers', () => ({
  cookies: async () => requestCookieStore(),
  headers: async () => world.headers,
}));

vi.mock('@/lib/email', () => ({ isEmailVerificationRequired: () => false }));

vi.mock('@/lib/funnel', () => ({
  readGuestIdFromRequestScope: async () => null,
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: async () => undefined,
  recordGuestPromotionEvent: async () => undefined,
}));

vi.mock('@/lib/prisma', () => {
  type Where = Record<string, unknown>;
  type Row = Record<string, unknown>;
  const matches = (row: Row, where: Where) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const find = (where: Where) => [...world.users.values()].find((row) => matches(row, where));
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: Where }) => {
        const row = find(where);
        return row ? { ...row } : null;
      },
      findUniqueOrThrow: async ({ where }: { where: Where }) => {
        const row = find(where);
        if (!row) throw new Error('not found');
        return { ...row };
      },
      create: async ({ data }: { data: Row }) => {
        const row: Row = {
          id: `user-${world.users.size + 1}`,
          role: 'USER',
          isGuest: false,
          image: null,
          password: null,
          emailVerified: null,
          guestLastActiveAt: null,
          createdAt: new Date(),
          ...data,
        };
        world.users.set(row.id as string, row);
        return { ...row };
      },
      update: async ({ where, data }: { where: Where; data: Row }) => {
        const row = find(where);
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Where; data: Row }) => {
        const rows = [...world.users.values()].filter((row) => matches(row, where));
        if (rows.length && data.googleSubject && find({ googleSubject: data.googleSubject })) {
          throw Object.assign(new Error('Unique subject'), { code: 'P2002' });
        }
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    emailVerificationToken: {
      create: async ({ data }: { data: { email: string; token: string; expiresAt: Date } }) => {
        world.requests.set(data.token, data);
      },
      deleteMany: async ({
        where,
      }: {
        where: { email: string; token?: string; expiresAt: { gt?: Date; lte?: Date } };
      }) => {
        let count = 0;
        for (const [token, record] of world.requests) {
          if (record.email !== where.email || (where.token && token !== where.token)) continue;
          if (where.expiresAt.gt && record.expiresAt <= where.expiresAt.gt) continue;
          if (where.expiresAt.lte && record.expiresAt > where.expiresAt.lte) continue;
          world.requests.delete(token);
          count++;
        }
        return { count };
      },
    },
    $queryRaw: async (_query: TemplateStringsArray, email: string) =>
      [...world.users.values()].filter((row) => String(row.email).toLowerCase() === email),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(prisma),
  };
  return { prisma };
});

vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  // Only the Google endpoints go offline: no discovery document, a local token and profile step
  // that checks the state and PKCE values exactly as openid-client does in production.
  const offline = <T extends { id: string }>(provider: T): T => {
    if (provider.id !== 'google') return provider;
    return {
      ...provider,
      wellKnown: undefined,
      issuer: 'https://accounts.google.com',
      idToken: false,
      authorization: {
        url: 'https://accounts.google.com/o/oauth2/v2/auth',
        params: { scope: 'openid email profile' },
      },
      token: {
        url: 'https://oauth2.googleapis.com/token',
        request: async ({
          params,
          checks,
        }: {
          params: Record<string, string>;
          checks: Record<string, string>;
        }) => {
          const { generators } = await import('openid-client');
          if (!params.code) throw new Error('no authorization code');
          if (!checks.state || params.state !== checks.state) throw new Error('state mismatch');
          const challenge = world.challenges.get(checks.state);
          if (
            !checks.code_verifier ||
            generators.codeChallenge(checks.code_verifier) !== challenge
          ) {
            throw new Error('pkce mismatch');
          }
          return { tokens: { access_token: 'google-access-token', token_type: 'Bearer' } };
        },
      },
      userinfo: {
        url: 'https://openidconnect.googleapis.com/v1/userinfo',
        request: async () => {
          if (!world.profile) throw new Error('no Google profile for this test');
          return world.profile;
        },
      },
    } as T;
  };
  return {
    ...actual,
    authOptions: { ...actual.authOptions, providers: actual.authOptions.providers!.map(offline) },
    googleLinkAuthOptions: (...args: Parameters<typeof actual.googleLinkAuthOptions>) => {
      const options = actual.googleLinkAuthOptions(...args);
      return options && { ...options, providers: options.providers!.map(offline) };
    },
    guestUpgradeAuthOptions: (secure: boolean) => {
      const options = actual.guestUpgradeAuthOptions(secure);
      return options && { ...options, providers: options.providers!.map(offline) };
    },
  };
});

// NextAuth's app-router handler reads the request's cookies with require('next/headers'), a CommonJS
// load that vi.mock does not reach. Its export is replaced here with the same request store.
const nodeRequire = createRequire(import.meta.url);
const nextHeaders = nodeRequire('next/headers') as Record<string, unknown>;
const originalCookies = nextHeaders.cookies;
const originalHeaders = nextHeaders.headers;
Object.defineProperty(nextHeaders, 'cookies', {
  value: async () => requestCookieStore(),
  configurable: true,
  writable: true,
});
Object.defineProperty(nextHeaders, 'headers', {
  value: async () => world.headers,
  configurable: true,
  writable: true,
});
afterAll(() => {
  Object.defineProperty(nextHeaders, 'cookies', {
    value: originalCookies,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(nextHeaders, 'headers', {
    value: originalHeaders,
    configurable: true,
    writable: true,
  });
});

const { GET, POST } = await import('@/app/api/auth/[...nextauth]/route');
const { POST: armGuestUpgrade } = await import('@/app/api/auth/guest-upgrade/route');
const {
  GUEST_UPGRADE_ARM_COOKIE,
  GUEST_UPGRADE_INTENT_COOKIE,
  GUEST_UPGRADE_START_FIELD,
  GUEST_UPGRADE_START_VALUE,
} = await import('@/lib/guest-upgrade-intent');

const { GOOGLE_LINK_START_FIELD, GOOGLE_LINK_START_VALUE } =
  await import('@/lib/google-link-intent');

const SECRET = 'test-secret-for-google-upgrade-flow';
const BASE = 'http://localhost:3000';
const REDIRECT_URI = `${BASE}/api/auth/callback/google`;
const ORDINARY_STATE = 'next-auth.state';
const UPGRADE_STATE = 'next-auth.guest-upgrade.state';
const UPGRADE_PKCE = 'next-auth.guest-upgrade.pkce.code_verifier';
const UPGRADE_CALLBACK_URL = 'next-auth.guest-upgrade.callback-url';

type Jar = Map<string, string>;

/** Applies Set-Cookie headers the way a browser does: cleared cookies are removed. */
function absorb(jar: Jar, response: Response) {
  for (const line of response.headers.getSetCookie()) {
    const [pair, ...attributes] = line.split(';');
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const cleared = value === '' || attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
    if (cleared) jar.delete(name);
    else jar.set(name, value);
  }
}

async function send(
  jar: Jar,
  method: 'GET' | 'POST',
  path: string,
  form?: Record<string, string>
): Promise<Response> {
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const headers = new Headers({ cookie });
  let body: string | undefined;
  if (form) {
    headers.set('content-type', 'application/x-www-form-urlencoded');
    body = new URLSearchParams(form).toString();
  }
  world.cookieHeader = cookie;
  world.headers = headers;
  const url = new URL(path, BASE);
  const request = new NextRequest(url, { method, headers, body });
  const nextauth = url.pathname
    .replace(/^\/api\/auth\/?/, '')
    .split('/')
    .filter(Boolean);
  const context = { params: Promise.resolve({ nextauth }) };
  const response = method === 'POST' ? await POST(request, context) : await GET(request, context);
  absorb(jar, response);
  return response;
}

/** POST /api/auth/guest-upgrade, as the register page calls it before signIn('google'). */
async function arm(jar: Jar): Promise<Response> {
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const headers = new Headers({ cookie });
  world.cookieHeader = cookie;
  world.headers = headers;
  const response = await armGuestUpgrade(
    new Request(new URL('/api/auth/guest-upgrade', BASE), { method: 'POST', headers })
  );
  absorb(jar, response);
  return response;
}

async function csrf(jar: Jar): Promise<string> {
  const response = await send(jar, 'GET', '/api/auth/csrf');
  return ((await response.json()) as { csrfToken: string }).csrfToken;
}

/**
 * Starts a round trip the way next-auth/react's signIn does: POST signin/google with the options as
 * form fields, then the URL it returns. `explicit` is the register page's start: it sends the
 * explicit-start field, and (unless `arm: false`) arms the upgrade first, as the page does. Without
 * the field the POST is ordinary, whatever cookies the browser holds. `url` is the URL the client
 * would navigate to: Google's authorization URL, or the register page for a refused start.
 */
async function startSignIn(
  jar: Jar,
  {
    explicit = false,
    arm: armFirst = explicit,
    link = false,
    validCsrf = true,
    callbackUrl = '/',
  }: {
    explicit?: boolean;
    arm?: boolean;
    link?: boolean;
    validCsrf?: boolean;
    callbackUrl?: string;
  } = {}
) {
  if (armFirst) await arm(jar);
  const csrfToken = validCsrf ? await csrf(jar) : '';
  const form: Record<string, string> = { csrfToken, callbackUrl, json: 'true' };
  if (explicit) form[GUEST_UPGRADE_START_FIELD] = GUEST_UPGRADE_START_VALUE;
  if (link) form[GOOGLE_LINK_START_FIELD] = GOOGLE_LINK_START_VALUE;
  const response = await send(jar, 'POST', '/api/auth/signin/google', form);
  const { url } = (await response.json()) as { url: string };
  const authorization = new URL(url);
  const state = authorization.searchParams.get('state');
  if (state) world.challenges.set(state, authorization.searchParams.get('code_challenge') ?? '');
  return { response, url, state };
}

/** Google's redirect back to the app for one round trip, always to the one redirect URI. */
function finishSignIn(jar: Jar, state: string | null, extra: Record<string, string> = {}) {
  const query = new URLSearchParams(
    state === null ? extra : { code: 'authorization-code', state, ...extra }
  );
  return send(jar, 'GET', `/api/auth/callback/google?${query.toString()}`);
}

function refusedTo(url: string): string | null {
  const { pathname, search } = new URL(url);
  return pathname === '/register' ? `${pathname}${search}` : null;
}

async function sessionSubjectOf(response: Response): Promise<string | null> {
  const line = response.headers
    .getSetCookie()
    .find((c) => c.startsWith('next-auth.session-token='));
  if (!line) return null;
  const token = line.slice('next-auth.session-token='.length).split(';')[0];
  const claims = await decode({ token, secret: SECRET });
  return (claims?.sub as string | undefined) ?? null;
}

async function guestSession(id: string): Promise<string> {
  return encode({
    token: {
      id,
      sub: id,
      isGuest: true,
      role: 'USER',
      email: `guest_${id}@guest.invalid`,
      sessionIssuedAt: Math.floor(Date.now() / 1000) - 30,
    },
    secret: SECRET,
    maxAge: 3600,
  });
}

function seedUser(id: string, email: string, googleSubject: string | null = null) {
  world.users.set(id, {
    id,
    email,
    name: 'Alex',
    googleSubject,
    image: null,
    role: 'USER',
    password: null,
    isGuest: false,
    emailVerified: new Date(),
    createdAt: new Date(Date.now() - 86_400_000),
    guestLastActiveAt: null,
  });
}

async function seedGuest(jar: Jar, id = 'guest-1') {
  world.users.set(id, {
    id,
    email: `guest_${id}@guest.invalid`,
    name: null,
    image: null,
    role: 'USER',
    password: null,
    isGuest: true,
    emailVerified: null,
    createdAt: new Date(Date.now() - 3_600_000),
    guestLastActiveAt: new Date(),
  });
  jar.set('next-auth.session-token', await guestSession(id));
  return id;
}

const shopper = {
  sub: 'google-sub-shopper',
  email: 'new@example.com',
  email_verified: true,
  name: 'Nina',
};
const alex = {
  sub: 'google-sub-alex',
  email: 'alex@example.com',
  email_verified: true,
  name: 'Alex',
};

beforeEach(() => {
  world.users.clear();
  world.requests.clear();
  world.challenges.clear();
  world.profile = null;
  world.cookieHeader = '';
  world.headers = new Headers();
  seedUser('user-existing', 'alex@example.com', alex.sub);
});

describe('one provider, one redirect URI for both flows (AGE-1667)', () => {
  it('an ordinary start and an explicit start both send Google to /api/auth/callback/google', async () => {
    const ordinary = await startSignIn(new Map());
    const guestJar: Jar = new Map();
    await seedGuest(guestJar);
    const explicit = await startSignIn(guestJar, { explicit: true });

    for (const started of [ordinary, explicit]) {
      expect(started.state).toBeTruthy();
      expect(new URL(started.url).searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
      expect(new URL(started.url).searchParams.get('client_id')).toBe('test-google-client-id');
    }
  });

  it('the explicit start consumes the arm and leaves no arm behind', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar);
    await startSignIn(jar, { explicit: true });

    expect(jar.has(GUEST_UPGRADE_ARM_COOKIE)).toBe(false);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(true);
  });
});

describe('round-trip cookies are namespaced per flow (AGE-1667)', () => {
  it('an ordinary start writes only the ordinary state cookie, and an explicit start only its own', async () => {
    const ordinary = new Map<string, string>();
    await startSignIn(ordinary);
    expect([...ordinary.keys()].filter((k) => k.includes('state') || k.includes('pkce'))).toEqual([
      ORDINARY_STATE,
      'next-auth.pkce.code_verifier',
    ]);

    const upgrade = new Map<string, string>();
    await seedGuest(upgrade);
    await startSignIn(upgrade, { explicit: true });
    expect(upgrade.has(UPGRADE_STATE)).toBe(true);
    expect(upgrade.has(UPGRADE_PKCE)).toBe(true);
    expect(upgrade.has(UPGRADE_CALLBACK_URL)).toBe(true);
    expect(upgrade.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(true);
    expect(upgrade.has(ORDINARY_STATE)).toBe(false);
  });
});

describe('the request names the start, not the cookies (AGE-1667)', () => {
  it('an ordinary start with a live arm in the browser stays ordinary and leaves the arm untouched', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar);
    await arm(jar);
    const armBefore = jar.get(GUEST_UPGRADE_ARM_COOKIE);
    expect(armBefore).toBeTruthy();

    const ordinary = await startSignIn(jar, { arm: false });

    expect(ordinary.state).toBeTruthy();
    expect(refusedTo(ordinary.url)).toBeNull();
    expect(jar.has(ORDINARY_STATE)).toBe(true);
    expect(jar.has(UPGRADE_STATE)).toBe(false);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(false);
    expect(jar.get(GUEST_UPGRADE_ARM_COOKIE)).toBe(armBefore);
  });

  it('an explicit start that follows an ordinary start with the arm still set completes the upgrade', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    await arm(jar);
    const ordinary = await startSignIn(jar, { arm: false });
    expect(ordinary.state).toBeTruthy();

    const upgrade = await startSignIn(jar, { explicit: true, arm: false });
    expect(refusedTo(upgrade.url)).toBeNull();
    expect(jar.has(GUEST_UPGRADE_ARM_COOKIE)).toBe(false);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(true);

    world.profile = shopper;
    const upgraded = await finishSignIn(jar, upgrade.state);
    expect(upgraded.headers.get('location')).not.toContain('upgrade=');
    expect(await sessionSubjectOf(upgraded)).toBe(guestId);
    expect(world.users.get(guestId)?.isGuest).toBe(false);
  });

  it('an explicit start without an arm is refused as JSON, and no ordinary start is made in its place', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar);

    const started = await startSignIn(jar, { explicit: true, arm: false });

    expect(refusedTo(started.url)).toBe('/register?upgrade=expired');
    expect(started.state).toBeNull();
    expect(jar.has(ORDINARY_STATE)).toBe(false);
    expect(jar.has(UPGRADE_STATE)).toBe(false);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(false);
  });

  it('a forged arm does not turn an ordinary start into a refusal', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar);
    jar.set(GUEST_UPGRADE_ARM_COOKIE, 'forged-value');

    const ordinary = await startSignIn(jar);

    expect(refusedTo(ordinary.url)).toBeNull();
    expect(ordinary.state).toBeTruthy();
    expect(jar.has(UPGRADE_STATE)).toBe(false);
    expect(jar.get(GUEST_UPGRADE_ARM_COOKIE)).toBe('forged-value');
  });
});

describe('ordinary Google sign-in (AGE-1667)', () => {
  it('signs a bound account in by subject even when Google reports a different verified email', async () => {
    const jar: Jar = new Map();
    world.profile = { ...alex, email: 'updated@example.com' };
    const { state } = await startSignIn(jar);

    const response = await finishSignIn(jar, state);

    expect(response.headers.get('location')).not.toContain('upgrade=');
    expect(await sessionSubjectOf(response)).toBe('user-existing');
  });
});

describe('ordinary sign-in and the upgrade overlap (AGE-1667)', () => {
  it('order 1: the ordinary start comes first, the upgrade completes, then the ordinary sign-in still completes', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    world.profile = alex;
    const ordinary = await startSignIn(jar);
    const upgrade = await startSignIn(jar, { explicit: true });
    world.profile = shopper;

    const upgraded = await finishSignIn(jar, upgrade.state);
    expect(upgraded.headers.get('location')).not.toContain('upgrade=');
    expect(await sessionSubjectOf(upgraded)).toBe(guestId);
    expect(world.users.get(guestId)?.isGuest).toBe(false);

    world.profile = alex;
    const signedIn = await finishSignIn(jar, ordinary.state);
    expect(signedIn.headers.get('location')).not.toContain('upgrade=');
    expect(await sessionSubjectOf(signedIn)).toBe('user-existing');
  });

  it('order 2: the upgrade starts first, the ordinary sign-in completes, and the upgrade is then refused', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const upgrade = await startSignIn(jar, { explicit: true });
    world.profile = alex;
    const ordinary = await startSignIn(jar);

    const signedIn = await finishSignIn(jar, ordinary.state);
    expect(signedIn.headers.get('location')).not.toContain('upgrade=');
    expect(await sessionSubjectOf(signedIn)).toBe('user-existing');

    // The browser now holds an ordinary account, not the guest: the upgrade must not promote it.
    world.profile = shopper;
    const refused = await finishSignIn(jar, upgrade.state);
    expect(refused.headers.get('location')).toContain('/register?upgrade=expired');
    expect(await sessionSubjectOf(refused)).toBeNull();
    expect(world.users.get(guestId)?.isGuest).toBe(true);
    expect(world.users.size).toBe(2);
  });
});

describe('explicit guest upgrade through Google (AGE-1667)', () => {
  it('promotes the live guest in place and signs that same id in', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const { state } = await startSignIn(jar, { explicit: true });
    world.profile = shopper;

    const response = await finishSignIn(jar, state);

    expect(response.headers.get('location')).not.toContain('upgrade=');
    expect(await sessionSubjectOf(response)).toBe(guestId);
    expect(world.users.get(guestId)).toMatchObject({ email: 'new@example.com', isGuest: false });
    expect(world.users.size).toBe(2);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(false);
    expect(jar.has(UPGRADE_STATE)).toBe(false);
  });

  it('refuses to start for a caller who is not a live guest: no round trip, no intent', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar, 'guest-1');
    expect((await arm(jar)).status).toBe(200);
    // The session now names another guest, so the armed guest is no longer the caller.
    jar.set('next-auth.session-token', await guestSession('guest-2'));

    const started = await startSignIn(jar, { explicit: true, arm: false });

    expect(refusedTo(started.url)).toBe('/register?upgrade=expired');
    expect(started.state).toBeNull();
    expect(jar.has(UPGRADE_STATE)).toBe(false);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(false);
    expect(jar.has(GUEST_UPGRADE_ARM_COOKIE)).toBe(false);
  });

  it('refuses a forged or garbage arm rather than starting an ordinary sign-in in its place', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar);
    jar.set(GUEST_UPGRADE_ARM_COOKIE, 'forged-value');

    const started = await startSignIn(jar, { explicit: true, arm: false });

    expect(refusedTo(started.url)).toBe('/register?upgrade=expired');
    expect(started.state).toBeNull();
    expect(jar.has(UPGRADE_STATE)).toBe(false);
  });

  it('a canceled upgrade promotes nothing, clears its own cookies, and leaves the guest as it was', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const { state } = await startSignIn(jar, { explicit: true });

    const canceled = await finishSignIn(jar, state, { error: 'access_denied' });

    expect(await sessionSubjectOf(canceled)).toBeNull();
    expect(world.users.get(guestId)?.isGuest).toBe(true);
    expect(world.users.size).toBe(2);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(false);
    expect(jar.has(UPGRADE_STATE)).toBe(false);

    // An ordinary sign-in afterwards is untouched by the canceled attempt.
    world.profile = alex;
    const ordinary = await startSignIn(jar);
    const signedIn = await finishSignIn(jar, ordinary.state);
    expect(await sessionSubjectOf(signedIn)).toBe('user-existing');
  });

  it('a newer attempt replaces an older one: the older callback is refused and the newer still promotes', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const older = await startSignIn(jar, { explicit: true });
    const newer = await startSignIn(jar, { explicit: true });
    expect(newer.state).not.toBe(older.state);
    world.profile = shopper;

    // The older round trip matches neither the intent nor its own cookie any more, so it is not
    // explicit: it fails inside NextAuth's ordinary checks (generic OAuth error), never as a sign-in.
    const refused = await finishSignIn(jar, older.state);
    expect(refused.headers.get('location')).not.toContain('upgrade=promoted');
    expect(await sessionSubjectOf(refused)).toBeNull();
    expect(world.users.get(guestId)?.isGuest).toBe(true);
    // The refusal does not clear the newer attempt's cookies.
    expect(jar.has(UPGRADE_STATE)).toBe(true);
    expect(jar.has(GUEST_UPGRADE_INTENT_COOKIE)).toBe(true);

    const promoted = await finishSignIn(jar, newer.state);
    expect(promoted.headers.get('location')).not.toContain('upgrade=');
    expect(world.users.get(guestId)?.isGuest).toBe(false);
    expect(world.users.size).toBe(2);
  });

  it('an explicit attempt whose intent has expired is refused, never signed up as an ordinary account', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const { state } = await startSignIn(jar, { explicit: true });
    // The 5-minute intent is gone; the round-trip cookies of the same attempt are still present.
    jar.delete(GUEST_UPGRADE_INTENT_COOKIE);
    world.profile = shopper;

    const response = await finishSignIn(jar, state);

    expect(response.headers.get('location')).toContain('/register?upgrade=expired');
    expect(await sessionSubjectOf(response)).toBeNull();
    expect(world.users.get(guestId)?.isGuest).toBe(true);
    expect(world.users.size).toBe(2);
    expect(jar.has(UPGRADE_STATE)).toBe(false);
  });

  it('a guest that expired before the callback yields no account and no session', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const { state } = await startSignIn(jar, { explicit: true });
    world.users.delete(guestId);
    world.profile = shopper;

    const response = await finishSignIn(jar, state);

    expect(response.headers.get('location')).toContain('/register?upgrade=expired');
    expect(await sessionSubjectOf(response)).toBeNull();
    expect(world.users.size).toBe(1);
  });

  it('a replayed callback promotes nothing, with the browser cookies or with an older copy of them', async () => {
    const jar: Jar = new Map();
    const guestId = await seedGuest(jar);
    const { state } = await startSignIn(jar, { explicit: true });
    const beforeCallback: Jar = new Map(jar);
    world.profile = shopper;
    const first = await finishSignIn(jar, state);
    expect(first.headers.get('location')).not.toContain('upgrade=');

    // The browser's cookies were cleared by the first callback: nothing left to validate against.
    const cleared = await finishSignIn(jar, state);
    expect(await sessionSubjectOf(cleared)).toBeNull();

    // An older copy of the cookies (a replay) passes NextAuth's checks, but the row is already an account.
    const replayed = await finishSignIn(beforeCallback, state);
    expect(replayed.headers.get('location')).toContain('/register?upgrade=expired');
    expect(await sessionSubjectOf(replayed)).toBeNull();
    expect(world.users.get(guestId)).toMatchObject({ email: 'new@example.com', isGuest: false });
    expect(world.users.size).toBe(2);
  });
});

async function accountSession(id: string, sessionId: string) {
  return encode({
    secret: SECRET,
    token: {
      id,
      sub: id,
      role: 'USER',
      isGuest: false,
      sessionId,
      sessionIssuedAt: Math.floor(Date.now() / 1000),
    },
  });
}

describe('explicit Google linking', () => {
  const accountId = 'link-account';
  const identity = { ...shopper, email: 'link@example.com' };
  const sessionCookie = 'next-auth.session-token';
  const linkStateCookie = 'next-auth.google-link.state';
  let jar: Jar;

  beforeEach(async () => {
    seedUser(accountId, 'Link@example.com');
    world.users.get(accountId)!.password = 'password-hash-fixture';
    jar = new Map([[sessionCookie, await accountSession(accountId, 'initiating-session')]]);
    world.profile = identity;
  });

  it('links once, preserves local credentials and the session, then allows ordinary Google login', async () => {
    const { state } = await startSignIn(jar, { link: true });
    const savedCookies = new Map(jar);
    expect(state).toBeTruthy();
    expect(jar.has(linkStateCookie)).toBe(true);
    expect(jar.has(ORDINARY_STATE)).toBe(false);

    const response = await finishSignIn(jar, state);
    expect(response.headers.get('location')).toBe(`${BASE}/account?google=linked`);
    expect(jar.get(sessionCookie)).toBe(savedCookies.get(sessionCookie));
    expect(jar.has(linkStateCookie)).toBe(false);
    expect(world.users.get(accountId)).toMatchObject({
      email: 'Link@example.com',
      password: 'password-hash-fixture',
      googleSubject: identity.sub,
    });
    expect(world.requests.size).toBe(0);

    const second = await finishSignIn(savedCookies, state);
    expect(second.headers.get('location')).toBe(`${BASE}/account?google=expired`);
    const signedOut: Jar = new Map();
    const ordinary = await startSignIn(signedOut);
    expect(await sessionSubjectOf(await finishSignIn(signedOut, ordinary.state))).toBe(accountId);
  });

  it.each(['anonymous', 'guest', 'missing CSRF'])(
    'refuses to start without a valid non-guest session and CSRF (%s)',
    async (caller) => {
      if (caller === 'anonymous') jar.delete(sessionCookie);
      if (caller === 'guest') await seedGuest(jar);
      const result = await startSignIn(jar, { link: true, validCsrf: caller !== 'missing CSRF' });
      expect(new URL(result.url).pathname).toBe('/account');
      expect(result.state).toBeNull();
      expect(world.requests.size).toBe(0);
    }
  );

  it.each(['different session', 'different user', 'expired'])(
    'refuses completion for %s',
    async (reason) => {
      const { state } = await startSignIn(jar, { link: true });
      if (reason === 'different session') {
        jar.set(sessionCookie, await accountSession(accountId, 'another-session'));
      }
      if (reason === 'different user') {
        jar.set(sessionCookie, await accountSession('user-existing', 'initiating-session'));
      }
      if (reason === 'expired') {
        for (const entry of world.requests.values()) entry.expiresAt = new Date(0);
      }
      const response = await finishSignIn(jar, state);
      expect(response.headers.get('location')).toBe(`${BASE}/account?google=expired`);
      expect(world.users.get(accountId)?.googleSubject).toBeNull();
    }
  );

  it.each(['unverified', 'email-mismatch', 'conflict'])(
    'consumes a valid request and preserves both accounts on %s',
    async (outcome) => {
      if (outcome === 'unverified') world.profile = { ...identity, email_verified: false };
      if (outcome === 'email-mismatch') world.profile = { ...identity, email: 'other@example.com' };
      if (outcome === 'conflict') world.profile = { ...identity, sub: alex.sub };
      const { state } = await startSignIn(jar, { link: true });
      const response = await finishSignIn(jar, state);
      expect(response.headers.get('location')).toBe(`${BASE}/account?google=${outcome}`);
      expect(world.requests.size).toBe(0);
      expect(world.users.get(accountId)?.googleSubject).toBeNull();
      expect(world.users.get('user-existing')?.googleSubject).toBe(alex.sub);
    }
  );

  it('keeps the ordinary and linking round trips independent', async () => {
    const ordinary = await startSignIn(jar);
    const linking = await startSignIn(jar, { link: true });
    expect(jar.has(ORDINARY_STATE)).toBe(true);
    expect(jar.has(linkStateCookie)).toBe(true);
    expect((await finishSignIn(jar, linking.state)).headers.get('location')).toContain(
      'google=linked'
    );
    world.profile = alex;
    expect(await sessionSubjectOf(await finishSignIn(jar, ordinary.state))).toBe('user-existing');
  });

  it('consumes a canceled request and preserves the current session', async () => {
    const { state } = await startSignIn(jar, { link: true });
    const savedCookies = new Map(jar);
    const response = await finishSignIn(jar, state, { error: 'access_denied' });
    expect(response.headers.get('location')).toBe(`${BASE}/account?google=failed`);
    expect(world.requests.size).toBe(0);
    expect(world.users.get(accountId)?.googleSubject).toBeNull();
    expect(jar.get(sessionCookie)).toBe(savedCookies.get(sessionCookie));
    const retry = await finishSignIn(savedCookies, state);
    expect(retry.headers.get('location')).toBe(`${BASE}/account?google=expired`);
  });
});

describe('the return address of a Google round trip (AGE-2113)', () => {
  const ADDRESS = '/categories/c1/products?listId=l1&q=a%26b';
  const kept = `callbackUrl=${encodeURIComponent(ADDRESS)}`.replace(/%20/g, '+');
  const addressOf = (location: string | null) => {
    const url = new URL(location!, 'http://localhost:3000');
    return [url.pathname, url.searchParams.get('callbackUrl')];
  };

  it('opens the address after a promotion', async () => {
    const jar: Jar = new Map();
    await seedGuest(jar);
    const { state } = await startSignIn(jar, { explicit: true, callbackUrl: ADDRESS });
    world.profile = shopper;
    const location = new URL((await finishSignIn(jar, state)).headers.get('location')!);
    expect(location.pathname + location.search).toBe(ADDRESS);
  });

  it('keeps the address in every refusal of an upgrade', async () => {
    // A refused start: no arm.
    const jar: Jar = new Map();
    await seedGuest(jar);
    const refused = await startSignIn(jar, { explicit: true, arm: false, callbackUrl: ADDRESS });
    expect(addressOf(refused.url)).toEqual(['/register', ADDRESS]);
    expect(refused.url).toContain(kept);

    // Canceled at Google: the page of the sign-in, still with the address.
    const canceled = await startSignIn(jar, { explicit: true, callbackUrl: ADDRESS });
    const answer = await finishSignIn(jar, canceled.state, { error: 'access_denied' });
    expect(addressOf(answer.headers.get('location'))).toEqual(['/login', ADDRESS]);

    // The address has an account.
    const taken = await startSignIn(jar, { explicit: true, callbackUrl: ADDRESS });
    world.profile = alex;
    const conflict = (await finishSignIn(jar, taken.state)).headers.get('location');
    expect(addressOf(conflict)).toEqual(['/register', ADDRESS]);
    expect(conflict).toContain('upgrade=email-taken');

    // The intent of the attempt is gone when Google answers.
    const lost = await startSignIn(jar, { explicit: true, callbackUrl: ADDRESS });
    jar.delete(GUEST_UPGRADE_INTENT_COOKIE);
    const expired = (await finishSignIn(jar, lost.state)).headers.get('location');
    expect(addressOf(expired)).toEqual(['/register', ADDRESS]);
    expect(expired).toContain('upgrade=expired');
  });

  it('keeps the address when an ordinary sign-in is canceled', async () => {
    const jar: Jar = new Map();
    const { state } = await startSignIn(jar, { callbackUrl: ADDRESS });
    await finishSignIn(jar, state, { error: 'access_denied' });
    // NextAuth sends its error page on to the sign-in page with the full URL of the address.
    const answer = await send(jar, 'GET', '/api/auth/signin?error=OAuthCallback');
    expect(addressOf(answer.headers.get('location'))).toEqual(['/login', ADDRESS]);
  });

  it.each(['https://evil.example/x', `/${'a'.repeat(512)}`])(
    'gives a refused start no address for %s',
    async (callbackUrl) => {
      const jar: Jar = new Map();
      await seedGuest(jar);
      const refused = await startSignIn(jar, { explicit: true, arm: false, callbackUrl });
      expect(refusedTo(refused.url)).toBe('/register?upgrade=expired');
    }
  );
});
