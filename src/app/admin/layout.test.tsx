// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages } from '@/i18n/messages';

// AGE-2094: the layout is the server gate of the whole /admin subtree. A refused administrator
// sees the Russian reason and their own id, never the configured owner id or admin content.
const prismaUser = vi.hoisted(() => ({ findUnique: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/prisma', () => ({ prisma: { user: prismaUser } }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_r: unknown, key: string) => key }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const { messages: all } = await import('@/i18n/messages');
  return {
    getTranslations: async ({ locale, namespace }: { locale: 'ru' | 'en'; namespace: string }) =>
      createTranslator({ locale, messages: all[locale], namespace: namespace as never }),
  };
});
vi.mock('next-intl', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The client provider needs a browser runtime; the gate decides what goes inside it.
  NextIntlClientProvider: ({ children, locale }: { children: React.ReactNode; locale: string }) => (
    <section data-intl-locale={locale}>{children}</section>
  ),
}));

import AdminLayout from './layout';

const signIn = (id: string, role = 'ADMIN', isGuest = false) => {
  authMock.mockResolvedValue({
    sessionIssuedAt: Math.floor(Date.UTC(2026, 10, 24) / 1000),
    user: { id, role, isGuest },
  });
  prismaUser.findUnique.mockResolvedValue({
    id,
    role,
    isGuest,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    guestLastActiveAt: null,
  });
};

async function render() {
  return renderToStaticMarkup(await AdminLayout({ children: <p>admin content</p> }));
}

describe('/admin layout gate', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it('renders the subtree in Russian for the owner', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    signIn('owner-id');
    const html = await render();
    expect(html).toContain('admin content');
    expect(html).toContain('data-intl-locale="ru"');
    expect(html).toContain('lang="ru"');
  });

  it('shows another administrator the not-owner reason and their own id only', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'secret-owner-id');
    signIn('other-admin');
    const html = await render();
    expect(html).not.toContain('admin content');
    expect(html).toContain(messages.ru.admin.ownerRefusal.notOwner);
    expect(html).toContain('other-admin');
    expect(html).toContain('docs/admin-owner.md');
    expect(html).not.toContain('secret-owner-id');
    expect(html).toContain('lang="ru"');
  });

  it.each(['', '  '])('names the missing variable when ADMIN_OWNER_ID is %j', async (value) => {
    vi.stubEnv('ADMIN_OWNER_ID', value);
    signIn('owner-id');
    const html = await render();
    expect(html).not.toContain('admin content');
    expect(html).toContain('Вход в админку не настроен: переменная ADMIN_OWNER_ID не задана');
    expect(html).toContain('owner-id');
  });

  it('keeps redirecting guests, regular accounts and signed-out visitors', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    signIn('owner-id', 'ADMIN', true);
    await expect(render()).rejects.toThrow('NEXT_REDIRECT /');
    signIn('owner-id', 'USER');
    await expect(render()).rejects.toThrow('NEXT_REDIRECT /');
    authMock.mockResolvedValue(null);
    await expect(render()).rejects.toThrow('NEXT_REDIRECT /');
  });
});
