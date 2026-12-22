// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-2094: the dashboard is server-rendered, so it must apply the shared owner check itself
// instead of trusting the proxy or hidden links.
const prismaUser = vi.hoisted(() => ({ findUnique: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());
const redirectMock = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  })
);

vi.mock('@/lib/prisma', () => ({ prisma: { user: prismaUser } }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_r: unknown, key: string) => key }));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'ru',
  getTranslations: async () => (key: string) => key,
}));

import AdminPage from './page';

const ISSUED_AT = Math.floor(Date.UTC(2026, 10, 24) / 1000);
const signIn = (id: string, role = 'ADMIN', isGuest = false) => {
  authMock.mockResolvedValue({ sessionIssuedAt: ISSUED_AT, user: { id, role, isGuest } });
  prismaUser.findUnique.mockResolvedValue({
    id,
    role,
    isGuest,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    guestLastActiveAt: null,
  });
};

async function renderPage() {
  const element = await AdminPage();
  return element ? renderToStaticMarkup(element) : '';
}

describe('/admin dashboard page', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it('shows the dashboard to the owner', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    signIn('owner-id');
    const html = await renderPage();
    expect(html).toContain('href="/admin/users"');
    expect(html).toContain('href="/admin/products"');
  });

  it('shows no admin links to another administrator', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    signIn('other-admin');
    const html = await renderPage();
    expect(html).not.toContain('/admin/users');
    expect(html).not.toContain('/admin/products');
  });

  it('shows no admin links to any administrator when ADMIN_OWNER_ID is empty', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', '');
    signIn('owner-id');
    const html = await renderPage();
    expect(html).not.toContain('/admin/users');
  });

  it('keeps redirecting a guest and a regular account to the shop', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    signIn('owner-id', 'ADMIN', true);
    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT /');
    signIn('owner-id', 'USER');
    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT /');
  });
});
