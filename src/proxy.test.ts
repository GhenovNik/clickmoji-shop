// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unstable_doesMiddlewareMatch as proxyRuns } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';

const { getTokenMock, findUserMock } = vi.hoisted(() => ({
  getTokenMock: vi.fn(),
  findUserMock: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: findUserMock } } }));

vi.mock('next-auth/jwt', () => ({ getToken: getTokenMock }));
vi.mock('@/lib/auth-security', () => ({
  checkRateLimit: async () => ({ allowed: true, resetAt: 0 }),
  getClientIp: () => '127.0.0.1',
  getRequestLocale: () => 'en',
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/funnel', () => ({
  FUNNEL_GUEST_COOKIE: 'guest',
  FUNNEL_GUEST_MAX_AGE_SECONDS: 60,
  mintGuestCredential: () => ({ guestId: 'g', cookieValue: 'v' }),
  recordFunnelEvent: async () => undefined,
  verifyGuestToken: () => 'g',
}));

import { AVATAR_KEYS, avatarPath } from '@/lib/avatars';
import proxy, { config } from './proxy';

const NOW = Date.now();
const validToken = {
  id: 'user_current',
  sub: 'user_current',
  role: 'USER',
  sessionIssuedAt: Math.floor((NOW - 60_000) / 1000),
};
const legacyToken = {
  id: 'user_current',
  role: 'ADMIN',
  email: 'ada@example.com',
  iat: 1_700_000_000,
};

const get = (path: string) =>
  new NextRequest(`http://localhost${path}`, { headers: { accept: 'text/html' } });

const redirectLocation = (response: Response) => response.headers.get('location');

describe('proxy session handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUserMock.mockResolvedValue({
      createdAt: new Date(NOW - 120_000),
      role: 'USER',
      isGuest: false,
    });
    vi.stubEnv('PLAYWRIGHT_AUTH_BYPASS', '');
  });

  it('sends a protected page without a session to /login', async () => {
    getTokenMock.mockResolvedValue(null);

    const response = await proxy(get('/lists'));

    expect(redirectLocation(response)).toBe('http://localhost/login');
  });

  it('treats a legacy token without issuance time as signed out, so /lists goes to /login', async () => {
    getTokenMock.mockResolvedValue(legacyToken);

    const response = await proxy(get('/lists'));

    expect(redirectLocation(response)).toBe('http://localhost/login');
  });

  it('keeps /login and /register open when the token is legacy, with no redirect loop', async () => {
    getTokenMock.mockResolvedValue(legacyToken);

    expect(redirectLocation(await proxy(get('/login')))).toBeNull();
    expect(redirectLocation(await proxy(get('/register')))).toBeNull();
  });

  it('keeps /login open without any token', async () => {
    getTokenMock.mockResolvedValue(null);

    expect(redirectLocation(await proxy(get('/login')))).toBeNull();
  });

  it('sends a well-formed signed-in user away from /login to the homepage', async () => {
    getTokenMock.mockResolvedValue(validToken);

    const response = await proxy(get('/login'));

    expect(redirectLocation(response)).toBe('http://localhost/');
  });

  it('does not grant /admin to a legacy token, and sends a non-admin away from /admin', async () => {
    getTokenMock.mockResolvedValue(legacyToken);
    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/login');

    getTokenMock.mockResolvedValue({ ...validToken, role: 'USER' });
    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/');
  });

  it('allows login and blocks protected pages when the account was deleted', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, role: 'ADMIN' });
    findUserMock.mockResolvedValue(null);

    expect(redirectLocation(await proxy(get('/login')))).toBeNull();
    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/login');
  });

  it('uses the current role instead of the role in the token', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, role: 'ADMIN' });

    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/');
  });

  it('lets a current administrator into /admin', async () => {
    // AGE-2094: the administrator must also be the configured owner.
    vi.stubEnv('ADMIN_OWNER_ID', 'user_current');
    findUserMock.mockResolvedValue({
      id: 'user_current',
      createdAt: new Date(NOW - 120_000),
      role: 'ADMIN',
    });
    getTokenMock.mockResolvedValue({ ...validToken, role: 'ADMIN' });

    expect(redirectLocation(await proxy(get('/admin')))).toBeNull();
  });
});

describe('proxy matcher', () => {
  it('leaves the files of the text recognizer alone and still covers every page', () => {
    for (const url of ['/ocr-v7/worker.min.js', '/ocr-v7/rus.traineddata.gz']) {
      expect(proxyRuns({ config, nextConfig: {}, url }), url).toBe(false);
    }
    for (const url of ['/ocr-v7', '/ocr-v7x', '/lists/ocr-v7/x', '/lists', '/admin', '/']) {
      expect(proxyRuns({ config, nextConfig: {}, url }), url).toBe(true);
    }
  });
});

describe('proxy matcher: the characters (AGE-2111)', () => {
  it('serves the pictures without a look at the session, and only them', () => {
    for (const key of AVATAR_KEYS) {
      expect(proxyRuns({ config, nextConfig: {}, url: avatarPath(key) }), key).toBe(false);
    }
    for (const url of ['/avatars', '/avatars/', '/avatars/apple.webp/x', '/lists/avatars/a.webp']) {
      expect(proxyRuns({ config, nextConfig: {}, url }), url).toBe(true);
    }
  });
});

describe('proxy guest handling: the account row is canonical', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PLAYWRIGHT_AUTH_BYPASS', '');
  });

  it('sends a guest away from /admin even when the token names an administrator', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, role: 'ADMIN', isGuest: false });
    findUserMock.mockResolvedValue({
      createdAt: new Date(NOW - 120_000),
      role: 'ADMIN',
      isGuest: true,
    });

    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/');
  });

  it('keeps a guest on protected pages and out of the login redirect loop', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, isGuest: true });
    findUserMock.mockResolvedValue({
      createdAt: new Date(NOW - 120_000),
      role: 'USER',
      isGuest: true,
    });

    expect(redirectLocation(await proxy(get('/lists')))).toBeNull();
    expect(redirectLocation(await proxy(get('/login')))).toBeNull();
    expect(redirectLocation(await proxy(get('/register')))).toBeNull();
  });

  it('signs out a superseded guest token whose row is now a registered account (AGE-1667)', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, role: 'ADMIN', isGuest: true });
    findUserMock.mockResolvedValue({
      createdAt: new Date(NOW - 120_000),
      role: 'ADMIN',
      isGuest: false,
    });

    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/login');
  });

  it('treats a token whose account row was deleted as signed out, even for a guest-looking token', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, isGuest: true });
    findUserMock.mockResolvedValue(null);

    expect(redirectLocation(await proxy(get('/lists')))).toBe('http://localhost/login');
  });
});

describe('proxy and jwt agree on a promoted guest (AGE-1667)', () => {
  const promotedRow = { createdAt: new Date(NOW - 120_000), role: 'USER', isGuest: false };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PLAYWRIGHT_AUTH_BYPASS', '');
  });

  it('a stale guest token (minted before promotion, same id) cannot reach a protected page', async () => {
    // Issued after the row was created, so the issuance check alone accepts it (the old gap).
    getTokenMock.mockResolvedValue({ ...validToken, isGuest: true });
    findUserMock.mockResolvedValue(promotedRow);

    expect(redirectLocation(await proxy(get('/lists')))).toBe('http://localhost/login');
  });

  it('a stale guest token can still open the sign-in page, so the visitor can log in again', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, isGuest: true });
    findUserMock.mockResolvedValue(promotedRow);

    expect(redirectLocation(await proxy(get('/login')))).toBeNull();
    expect(redirectLocation(await proxy(get('/register')))).toBeNull();
  });

  it('a fresh guest token for a live guest row still gets the guest session', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, isGuest: true });
    findUserMock.mockResolvedValue({ ...promotedRow, isGuest: true });

    expect(redirectLocation(await proxy(get('/lists')))).toBeNull();
    // A live guest may visit the sign-in page; only an account is sent home from it.
    expect(redirectLocation(await proxy(get('/login')))).toBeNull();
  });

  it('an ordinary token for an ordinary row is unchanged: sign-in page redirects home', async () => {
    getTokenMock.mockResolvedValue({ ...validToken, isGuest: false });
    findUserMock.mockResolvedValue(promotedRow);

    expect(redirectLocation(await proxy(get('/login')))).toBe('http://localhost/');
  });
});

describe('proxy owner-only administration (AGE-2094)', () => {
  const adminRow = (id: string, isGuest = false) => ({
    id,
    createdAt: new Date(NOW - 120_000),
    role: 'ADMIN',
    isGuest,
  });
  const tokenFor = (id: string) => ({ ...validToken, id, sub: id, role: 'ADMIN' });
  const withCookies = (path: string, cookie: string) =>
    new NextRequest(`http://localhost${path}`, { headers: { accept: 'text/html', cookie } });
  const forwardedCookies = (response: Response) =>
    response.headers.get('x-middleware-request-cookie') ?? '';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PLAYWRIGHT_AUTH_BYPASS', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('lets the owner into the whole subtree', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    getTokenMock.mockResolvedValue(tokenFor('owner-id'));
    findUserMock.mockResolvedValue(adminRow('owner-id'));

    expect(redirectLocation(await proxy(get('/admin')))).toBeNull();
    expect(redirectLocation(await proxy(get('/admin/users')))).toBeNull();
  });

  it('keeps another administrator on the /admin refusal page and out of the subtree', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    getTokenMock.mockResolvedValue(tokenFor('other-admin'));
    findUserMock.mockResolvedValue(adminRow('other-admin'));

    // The /admin page itself re-checks on the server and renders only the refusal.
    expect(redirectLocation(await proxy(get('/admin')))).toBeNull();
    for (const path of ['/admin/users', '/admin/products', '/admin/funnel']) {
      expect(redirectLocation(await proxy(get(path)))).toBe('http://localhost/admin');
    }
  });

  it.each(['', '   '])(
    'closes the subtree for every administrator when ADMIN_OWNER_ID is %j',
    async (value) => {
      vi.stubEnv('ADMIN_OWNER_ID', value);
      getTokenMock.mockResolvedValue(tokenFor('owner-id'));
      findUserMock.mockResolvedValue(adminRow('owner-id'));

      expect(redirectLocation(await proxy(get('/admin/categories')))).toBe(
        'http://localhost/admin'
      );
    }
  );

  it('sends a guest away even when its id is the owner id', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    getTokenMock.mockResolvedValue(tokenFor('owner-id'));
    findUserMock.mockResolvedValue(adminRow('owner-id', true));

    expect(redirectLocation(await proxy(get('/admin')))).toBe('http://localhost/');
    expect(redirectLocation(await proxy(get('/admin/users')))).toBe('http://localhost/');
  });

  it('never lets the Playwright bypass cookie into administration', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    vi.stubEnv('PLAYWRIGHT_AUTH_BYPASS', '1');
    vi.stubEnv('PLAYWRIGHT_AUTH_BYPASS_TOKEN', 'bypass');
    getTokenMock.mockResolvedValue(null);

    const response = await proxy(withCookies('/admin', 'clickmoji-e2e-auth=bypass'));
    expect(redirectLocation(response)).toBe('http://localhost/');
  });

  it('treats only /admin and /admin/* as administration', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    getTokenMock.mockResolvedValue({ ...validToken, role: 'USER' });
    findUserMock.mockResolvedValue({ ...adminRow('user_current'), role: 'USER' });

    expect(redirectLocation(await proxy(get('/admin-other')))).toBeNull();
    expect(forwardedCookies(await proxy(get('/admin-other')))).toBe('');
  });

  it('renders administration in Russian for this request only, without Set-Cookie', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    getTokenMock.mockResolvedValue(tokenFor('owner-id'));
    findUserMock.mockResolvedValue(adminRow('owner-id'));

    const admin = await proxy(withCookies('/admin/products', 'NEXT_LOCALE=en; other=1'));
    expect(forwardedCookies(admin)).toContain('NEXT_LOCALE=ru');
    expect(forwardedCookies(admin)).toContain('other=1');
    expect(admin.headers.get('set-cookie')).toBeNull();

    const shop = await proxy(withCookies('/lists', 'NEXT_LOCALE=en'));
    expect(forwardedCookies(shop)).toBe('');
    expect(shop.headers.get('set-cookie')).toBeNull();
  });

  it('renders the refusal page in Russian too', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    getTokenMock.mockResolvedValue(tokenFor('other-admin'));
    findUserMock.mockResolvedValue(adminRow('other-admin'));

    const response = await proxy(withCookies('/admin', 'NEXT_LOCALE=en'));
    expect(forwardedCookies(response)).toContain('NEXT_LOCALE=ru');
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});
