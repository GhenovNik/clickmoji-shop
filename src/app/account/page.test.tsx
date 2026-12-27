import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { WithQueryClient } from '@/test/with-query-client';
import { getProviders } from 'next-auth/react';
import { renderWithIntl } from '@/test/intl';
import { messages } from '@/i18n/messages';
import type { Locale } from '@/i18n/config';
import type { ReactElement } from 'react';

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  pathname: '/categories',
  search: new URLSearchParams(),
}));

const auth = vi.hoisted(() => ({
  session: {
    data: { user: { id: 'u1', email: 'user@example.com', name: 'Alice', role: 'USER' } } as unknown,
    status: 'authenticated' as 'authenticated' | 'loading' | 'unauthenticated',
  },
  signOut: vi.fn(),
}));

const intlServer = vi.hoisted(() => ({
  locale: 'ru' as Locale,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
  usePathname: () => nav.pathname,
  useSearchParams: () => nav.search,
}));

vi.mock('next-auth/react', () => ({
  useSession: () => auth.session,
  signOut: auth.signOut,
  signIn: vi.fn(),
  getProviders: vi.fn(async () => ({})),
}));

vi.mock('@/components/Providers', () => ({ useRequestSessionRefresh: () => () => {} }));

vi.mock('next-intl/server', () => ({
  getLocale: async () => intlServer.locale,
  getTranslations: async (namespace: keyof (typeof messages)['ru']) =>
    createTranslator({
      locale: intlServer.locale,
      messages: messages[intlServer.locale],
      namespace,
    }),
}));

import AccountPage from './page';
import RegisterPage from '@/app/register/page';
import UserMenu from '@/components/UserMenu';
import MobileNav from '@/components/layout/MobileNav';
import SiteFooter from '@/components/layout/SiteFooter';
import TermsPage from '@/app/terms/page';
import PrivacyPage from '@/app/privacy/page';
import LoginPage from '@/app/login/page';

function mockProfileFetch(hasPassword = true, isGuest = false, name = isGuest ? null : 'Alice') {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === '/api/account' && (!init?.method || init.method === 'GET')) {
      return Response.json({
        user: {
          id: 'u1',
          email: isGuest ? 'guest_fixture@guest.clickmoji.invalid' : 'user@example.com',
          name,
          role: 'USER',
          createdAt: '2026-11-20T10:00:00.000Z',
          hasPassword,
          isGuest,
        },
      });
    }
    if (url === '/api/account/password') {
      return Response.json({ success: true, message: 'Password updated' });
    }
    if (url === '/api/account' && init?.method === 'DELETE') {
      return Response.json({ success: true, message: 'Account deleted' });
    }
    return Response.json({}, { status: 404 });
  });
}

// No form is on the page before its row is pressed (AGE-2111).
async function openSheet(row: 'editProfile' | 'access' | 'share' | 'remove', locale: Locale) {
  fireEvent.click(await screen.findByRole('button', { name: messages[locale].account.menu[row] }));
}

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  auth.signOut.mockReset().mockResolvedValue(undefined);
  auth.session = {
    data: { user: { id: 'u1', email: 'user@example.com', name: 'Alice', role: 'USER' } },
    status: 'authenticated',
  };
  intlServer.locale = 'ru';
  nav.pathname = '/categories';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AccountPage', () => {
  it.each(['ru', 'en'] as const)(
    'renders profile, password form and deletion on request, without export or documents, in %s',
    async (locale) => {
      vi.stubGlobal('fetch', mockProfileFetch(true));
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      const headingText = locale === 'ru' ? /Аккаунт/ : /Account/;
      expect(await screen.findByRole('heading', { name: headingText })).toBeTruthy();
      expect(screen.getByText('user@example.com')).toBeTruthy();
      expect(document.querySelector('input')).toBeNull();
      await openSheet('access', locale);
      expect(document.getElementById('currentPassword')).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      await openSheet('remove', locale);
      expect(document.getElementById('deletePassword')).toBeTruthy();
      expect(screen.getByText(messages[locale].account.delete.description)).toBeTruthy();
      // The data export and the documents section are gone from the account page.
      expect(screen.queryByRole('button', { name: /JSON/ })).toBeNull();
      expect(screen.queryByRole('link', { name: messages[locale].legal.links.terms })).toBeNull();
      expect(screen.queryByRole('link', { name: messages[locale].legal.links.privacy })).toBeNull();
      expect(document.querySelector('[href="/api/account/export"]')).toBeNull();
    }
  );

  it.each(['ru', 'en'] as const)(
    'explains Google sign-in without local password and uses confirmation phrase in %s',
    async (locale) => {
      vi.stubGlobal('fetch', mockProfileFetch(false));
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      await openSheet('access', locale);
      expect(screen.getByText(messages[locale].account.password.googleNoticeBody)).toBeTruthy();
      expect(document.getElementById('currentPassword')).toBeNull();
      fireEvent.keyDown(window, { key: 'Escape' });
      await openSheet('remove', locale);
      expect(document.getElementById('deleteConfirmation')).toBeTruthy();
      expect(screen.getByPlaceholderText(messages[locale].account.delete.phraseWord)).toBeTruthy();
    }
  );

  it.each(['ru', 'en'] as const)(
    'labels a server guest as Guest and hides password change and deletion in %s',
    async (locale) => {
      vi.stubGlobal('fetch', mockProfileFetch(false, true));
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      expect(
        await screen.findByText(messages[locale].account.profile.signInMethodGuest)
      ).toBeTruthy();
      expect(screen.queryByText(messages[locale].account.profile.signInMethodGoogle)).toBeNull();
      for (const row of ['editProfile', 'access', 'remove'] as const) {
        const name = messages[locale].account.menu[row];
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(screen.queryByText(messages[locale].account.delete.description)).toBeNull();
      expect(document.getElementById('currentPassword')).toBeNull();
      expect(document.getElementById('deleteConfirmation')).toBeNull();
      expect(document.getElementById('deletePassword')).toBeNull();
      expect(screen.queryByText(/@guest\.clickmoji\.invalid/)).toBeNull();
      expect(screen.getByText(messages[locale].guest.account.subtitle)).toBeTruthy();
    }
  );

  it('keeps a supplied guest name visible', async () => {
    vi.stubGlobal('fetch', mockProfileFetch(false, true, 'Alice'));
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale: 'en' }
    );
    expect(await screen.findByText('Alice')).toBeTruthy();
    expect(screen.getByText(messages.en.guest.account.subtitle)).toBeTruthy();
  });

  it.each(['ru', 'en'] as const)(
    'keeps a passwordless Google user on Google, with the notice and phrase deletion, in %s',
    async (locale) => {
      vi.stubGlobal('fetch', mockProfileFetch(false, false));
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      expect(await screen.findByText('user@example.com')).toBeTruthy();
      expect(screen.queryByText(messages[locale].account.profile.signInMethodGuest)).toBeNull();
      expect(screen.getByText('Alice')).toBeTruthy();
      await openSheet('access', locale);
      expect(screen.getByText(messages[locale].account.password.googleNoticeBody)).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      await openSheet('remove', locale);
      expect(screen.getByText(messages[locale].account.delete.title)).toBeTruthy();
      expect(document.getElementById('deleteConfirmation')).toBeTruthy();
    }
  );

  it('submits password change and shows server feedback', async () => {
    const fetchMock = mockProfileFetch(true);
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale: 'en' }
    );

    await openSheet('access', 'en');
    fireEvent.change(document.getElementById('currentPassword')!, {
      target: { value: 'OldPass123' },
    });
    fireEvent.change(document.getElementById('newPassword')!, {
      target: { value: 'NewPass456' },
    });
    fireEvent.change(document.getElementById('confirmNewPassword')!, {
      target: { value: 'NewPass456' },
    });
    fireEvent.submit(document.getElementById('currentPassword')!.closest('form')!);

    // The text of the page, not the one of the answer: it follows a language switch.
    expect(await screen.findByText(messages.en.account.password.success)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account/password',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ currentPassword: 'OldPass123', newPassword: 'NewPass456' }),
      })
    );
  });

  it('signs out and redirects after account deletion', async () => {
    const fetchMock = mockProfileFetch(true);
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale: 'en' }
    );

    await openSheet('remove', 'en');
    fireEvent.change(document.getElementById('deletePassword')!, {
      target: { value: 'OldPass123' },
    });
    fireEvent.submit(document.getElementById('deletePassword')!.closest('form')!);

    expect(await screen.findByText('Account deleted')).toBeTruthy();
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledWith({ redirect: false }));
    expect(nav.push).toHaveBeenCalledWith('/login?deleted=true');
  });
});

describe('AccountPage guest and upgraded views (AGE-1667)', () => {
  it.each(['ru', 'en'] as const)(
    'hides the technical guest address and offers the save-account action in %s',
    async (locale) => {
      window.history.replaceState({}, '', '/account');
      vi.stubGlobal('fetch', mockProfileFetch(false, true, null));
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      const cta = await screen.findByRole('link', {
        name: messages[locale].guest.offer.create,
      });
      // Registration returns to the page of the offer.
      expect(cta.getAttribute('href')).toBe('/register?callbackUrl=%2Faccount');
      expect(document.body.textContent).not.toContain('@guest.clickmoji.invalid');
    }
  );

  it('shows the email and no save-account action after the account is upgraded', async () => {
    vi.stubGlobal('fetch', mockProfileFetch(false, false, 'Alice'));
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale: 'en' }
    );

    expect(await screen.findByText('user@example.com')).toBeTruthy();
    expect(screen.queryByRole('link', { name: messages.en.guest.offer.create })).toBeNull();
  });
});

describe('Navigation, registration links, footer and legal stubs', () => {
  it('links to /account from UserMenu and MobileNav in RU and EN', () => {
    for (const locale of ['ru', 'en'] as const) {
      const menu = renderWithIntl(<UserMenu />, { locale });
      const menuLink = screen.getByRole('link', { name: messages[locale].nav.account });
      expect(menuLink).toHaveAttribute('href', '/account');
      menu.unmount();

      const mobile = renderWithIntl(<MobileNav />, { locale });
      const mobileLink = screen.getByRole('link', { name: messages[locale].nav.account });
      expect(mobileLink).toHaveAttribute('href', '/account');
      mobile.unmount();
    }
  });

  it('shows legal links in RegisterPage and SiteFooter without using <nav> in footer', () => {
    auth.session = { data: null, status: 'unauthenticated' };
    const reg = renderWithIntl(<RegisterPage />, { locale: 'ru' });
    expect(screen.getByRole('link', { name: 'Условия использования' })).toHaveAttribute(
      'href',
      '/terms'
    );
    expect(screen.getByRole('link', { name: 'Политика конфиденциальности' })).toHaveAttribute(
      'href',
      '/privacy'
    );
    reg.unmount();

    const footer = renderWithIntl(<SiteFooter />, { locale: 'en' });
    expect(document.querySelector('footer')).toBeTruthy();
    expect(document.querySelector('nav')).toBeNull();
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms'
    );
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy'
    );
    footer.unmount();
  });

  it.each(['ru', 'en'] as const)('renders /terms and /privacy stubs in %s', (locale) => {
    const expectedBadge = locale === 'ru' ? 'Текст готовится' : 'Text is being prepared';

    const terms = renderWithIntl(<TermsPage />, { locale });
    expect(screen.getByText(expectedBadge)).toBeTruthy();
    terms.unmount();

    const privacy = renderWithIntl(<PrivacyPage />, { locale });
    expect(screen.getByText(expectedBadge)).toBeTruthy();
    privacy.unmount();
  });

  it.each(['ru', 'en'] as const)(
    'shows deleted account banner on /login?deleted=true in %s',
    (locale) => {
      nav.search = new URLSearchParams('deleted=true');
      const view = renderWithIntl(<LoginPage />, { locale });
      expect(screen.getByText(messages[locale].auth.login.accountDeleted)).toBeTruthy();
      view.unmount();
      nav.search = new URLSearchParams();
    }
  );
});

// AGE-1977: the page, a switchable locale and the server answers it renders.
type Profile = {
  role: 'USER' | 'ADMIN';
  isOnlyAdmin: boolean;
  hasPassword: boolean;
  hasGoogle?: boolean;
};

function accountFetch(
  profile: Profile,
  answers: {
    get?: () => Response | Promise<Response>;
    del?: () => Response | Promise<Response>;
    password?: () => Response | Promise<Response>;
  } = {}
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === '/api/account' && (!init?.method || init.method === 'GET')) {
      if (answers.get) return answers.get();
      return Response.json({
        user: {
          id: 'u1',
          email: 'user@example.com',
          name: 'Alice',
          createdAt: '2026-11-20T10:00:00.000Z',
          isGuest: false,
          ...profile,
        },
      });
    }
    if (url === '/api/account' && init?.method === 'DELETE' && answers.del) return answers.del();
    if (url === '/api/account/password' && answers.password) return answers.password();
    return Response.json({}, { status: 404 });
  });
}

function renderSwitchable(ui: ReactElement, locale: Locale) {
  const wrap = (l: Locale) => (
    <WithQueryClient>
      <NextIntlClientProvider locale={l} messages={messages[l]} timeZone="UTC">
        {ui}
      </NextIntlClientProvider>
    </WithQueryClient>
  );
  const view = render(wrap(locale));
  return { ...view, switchTo: (l: Locale) => view.rerender(wrap(l)) };
}

const ONLY_ADMIN_TEXT = {
  ru: 'Нельзя удалить единственного администратора',
  en: 'You can’t delete the only administrator',
} as const;

describe('AccountPage: the only administrator (AGE-1977)', () => {
  it.each(['ru', 'en'] as const)(
    'replaces the deletion row with an explanation in %s',
    async (locale) => {
      vi.stubGlobal('fetch', accountFetch({ role: 'ADMIN', isOnlyAdmin: true, hasPassword: true }));
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      expect(await screen.findByText(ONLY_ADMIN_TEXT[locale])).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: messages[locale].account.menu.remove })
      ).toBeNull();
      // The rest of the account stays as it was.
      await openSheet('access', locale);
      expect(document.getElementById('currentPassword')).toBeTruthy();
    }
  );

  it.each([
    ['ru', true],
    ['ru', false],
    ['en', true],
    ['en', false],
  ] as const)(
    'shows the Google block next to the explanation in %s, Google linked: %s (AGE-1895)',
    async (locale, hasGoogle) => {
      vi.mocked(getProviders).mockResolvedValueOnce({ google: { id: 'google' } } as never);
      vi.stubGlobal(
        'fetch',
        accountFetch({ role: 'ADMIN', isOnlyAdmin: true, hasPassword: true, hasGoogle })
      );
      renderWithIntl(
        <WithQueryClient>
          <AccountPage />
        </WithQueryClient>,
        { locale }
      );

      const google = messages[locale].account.google;
      expect(await screen.findByText(ONLY_ADMIN_TEXT[locale])).toBeTruthy();
      await openSheet('access', locale);
      if (hasGoogle) {
        expect(await screen.findByText(google.linked)).toBeTruthy();
        expect(screen.queryByRole('button', { name: google.link })).toBeNull();
      } else {
        expect(await screen.findByRole('button', { name: google.link })).toBeTruthy();
        expect(screen.queryByText(google.linked)).toBeNull();
      }
      expect(document.getElementById('deletePassword')).toBeNull();
    }
  );

  it('keeps the deletion form for an administrator when another one exists', async () => {
    vi.stubGlobal('fetch', accountFetch({ role: 'ADMIN', isOnlyAdmin: false, hasPassword: true }));
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale: 'en' }
    );

    await openSheet('remove', 'en');
    expect(screen.getByText(messages.en.account.delete.description)).toBeTruthy();
    expect(document.getElementById('deletePassword')).toBeTruthy();
    expect(screen.queryByText(ONLY_ADMIN_TEXT.en)).toBeNull();
  });

  it('shows a coded server refusal for the last admin in the current language', async () => {
    vi.stubGlobal(
      'fetch',
      accountFetch(
        { role: 'ADMIN', isOnlyAdmin: false, hasPassword: true },
        {
          del: () =>
            Response.json({ error: ONLY_ADMIN_TEXT.ru, code: 'LAST_ADMIN' }, { status: 409 }),
        }
      )
    );
    const view = renderSwitchable(<AccountPage />, 'ru');
    await openSheet('remove', 'ru');
    fireEvent.change(document.getElementById('deletePassword')!, {
      target: { value: 'Password123' },
    });
    fireEvent.submit(document.getElementById('deletePassword')!.closest('form')!);

    expect(await screen.findByText(ONLY_ADMIN_TEXT.ru)).toBeTruthy();
    view.switchTo('en');
    expect(await screen.findByText(ONLY_ADMIN_TEXT.en)).toBeTruthy();
    expect(auth.signOut).not.toHaveBeenCalled();
  });
});

describe('AccountPage: visible errors follow the language switch (AGE-1977)', () => {
  async function submitDelete(locale: Locale, value = 'Password123') {
    await openSheet('remove', locale);
    fireEvent.change(document.getElementById('deletePassword')!, { target: { value } });
    fireEvent.submit(document.getElementById('deletePassword')!.closest('form')!);
  }

  it('translates a coded deletion error again after switching RU to EN', async () => {
    vi.stubGlobal(
      'fetch',
      accountFetch(
        { role: 'USER', isOnlyAdmin: false, hasPassword: true },
        {
          del: () =>
            Response.json(
              { error: 'Неверный текущий пароль', code: 'INCORRECT_PASSWORD' },
              { status: 400 }
            ),
        }
      )
    );
    const view = renderSwitchable(<AccountPage />, 'ru');
    await submitDelete('ru');

    expect(await screen.findByText('Неверный текущий пароль')).toBeTruthy();
    view.switchTo('en');
    expect(await screen.findByText('Current password is incorrect')).toBeTruthy();
    expect(screen.queryByText('Неверный текущий пароль')).toBeNull();
  });

  it('translates the deletion fallback after a network failure, EN to RU', async () => {
    vi.stubGlobal(
      'fetch',
      accountFetch(
        { role: 'USER', isOnlyAdmin: false, hasPassword: true },
        { del: () => Promise.reject(new TypeError('Failed to fetch')) }
      )
    );
    const view = renderSwitchable(<AccountPage />, 'en');
    await submitDelete('en');

    expect(await screen.findByText(messages.en.api.account.deleteFailed)).toBeTruthy();
    view.switchTo('ru');
    expect(await screen.findByText(messages.ru.api.account.deleteFailed)).toBeTruthy();
  });

  it('translates a rate limit without a code by its status', async () => {
    vi.stubGlobal(
      'fetch',
      accountFetch(
        { role: 'USER', isOnlyAdmin: false, hasPassword: true },
        { del: () => Response.json({ error: messages.ru.api.rateLimited }, { status: 429 }) }
      )
    );
    const view = renderSwitchable(<AccountPage />, 'ru');
    await submitDelete('ru');

    expect(await screen.findByText(messages.ru.api.rateLimited)).toBeTruthy();
    view.switchTo('en');
    expect(await screen.findByText(messages.en.api.rateLimited)).toBeTruthy();
  });

  it('translates a coded password-change error and a local mismatch after switching', async () => {
    vi.stubGlobal(
      'fetch',
      accountFetch(
        { role: 'USER', isOnlyAdmin: false, hasPassword: true },
        {
          password: () =>
            Response.json(
              { error: 'Неверный текущий пароль', code: 'INCORRECT_CURRENT_PASSWORD' },
              { status: 400 }
            ),
        }
      )
    );
    const view = renderSwitchable(<AccountPage />, 'ru');
    await openSheet('access', 'ru');
    const fill = (current: string, next: string, confirm: string) => {
      fireEvent.change(document.getElementById('currentPassword')!, {
        target: { value: current },
      });
      fireEvent.change(document.getElementById('newPassword')!, { target: { value: next } });
      fireEvent.change(document.getElementById('confirmNewPassword')!, {
        target: { value: confirm },
      });
      fireEvent.submit(document.getElementById('currentPassword')!.closest('form')!);
    };

    fill('OldPass123', 'NewPass456', 'NewPass456');
    expect(await screen.findByText('Неверный текущий пароль')).toBeTruthy();
    view.switchTo('en');
    expect(await screen.findByText('Current password is incorrect')).toBeTruthy();

    fill('OldPass123', 'NewPass456', 'Different789');
    expect(await screen.findByText(messages.en.auth.common.passwordsMismatch)).toBeTruthy();
    view.switchTo('ru');
    expect(await screen.findByText(messages.ru.auth.common.passwordsMismatch)).toBeTruthy();
  });

  it('translates a coded profile load error after switching', async () => {
    vi.stubGlobal(
      'fetch',
      accountFetch(
        { role: 'USER', isOnlyAdmin: false, hasPassword: true },
        {
          get: () =>
            Response.json(
              { error: messages.ru.api.account.fetchFailed, code: 'FETCH_FAILED' },
              { status: 500 }
            ),
        }
      )
    );
    const view = renderSwitchable(<AccountPage />, 'ru');

    expect(await screen.findByText(messages.ru.api.account.fetchFailed)).toBeTruthy();
    view.switchTo('en');
    expect(await screen.findByText(messages.en.api.account.fetchFailed)).toBeTruthy();
  });
});

describe('AccountPage: confirmation word hint (AGE-1977)', () => {
  it.each([
    ['ru', 'удалить', 'УДАЛИТЬ'],
    ['en', 'delete', 'DELETE'],
    ['es', 'eliminar', 'ELIMINAR'],
  ] as const)('asks for the word without capitals in %s', async (locale, word, capitals) => {
    vi.stubGlobal('fetch', accountFetch({ role: 'USER', isOnlyAdmin: false, hasPassword: false }));
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale }
    );

    await openSheet('remove', locale);
    const input = screen.getByPlaceholderText(word) as HTMLInputElement;
    expect(input.id).toBe('deleteConfirmation');
    const label = document.querySelector('label[for="deleteConfirmation"]')!;
    expect(label.textContent).toContain(word);
    expect(document.body.textContent).not.toContain(capitals);
  });

  it('sends the confirmation word as typed, in mixed case', async () => {
    const fetchMock = accountFetch(
      { role: 'USER', isOnlyAdmin: false, hasPassword: false },
      { del: () => Response.json({ success: true }) }
    );
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(
      <WithQueryClient>
        <AccountPage />
      </WithQueryClient>,
      { locale: 'ru' }
    );

    await openSheet('remove', 'ru');
    const input = screen.getByPlaceholderText('удалить');
    fireEvent.change(input, { target: { value: 'УдАлИтЬ' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/login?deleted=true'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ confirmation: 'УдАлИтЬ' }),
      })
    );
  });
});

describe('UserMenu account link next to the bottom navigation (AGE-1977)', () => {
  const adminSession = {
    data: { user: { id: 'u1', email: 'admin@example.com', name: 'Admin', role: 'ADMIN' } },
    status: 'authenticated' as const,
  };

  it.each(['ru', 'en'] as const)(
    'hides the header account link only below the breakpoint where MobileNav shows, in %s',
    (locale) => {
      auth.session = adminSession;
      nav.pathname = '/categories';

      const mobile = renderWithIntl(<MobileNav />, { locale });
      const bottomNav = document.querySelector('nav')!;
      // MobileNav is visible below `sm` only.
      expect(bottomNav.className.split(/\s+/)).toContain('sm:hidden');
      expect(
        within(bottomNav).getByRole('link', { name: messages[locale].nav.account })
      ).toHaveAttribute('href', '/account');
      mobile.unmount();

      renderWithIntl(<UserMenu />, { locale });
      const header = screen.getByRole('link', { name: messages[locale].nav.account });
      const classes = header.className.split(/\s+/);
      // Narrow: hidden, the bottom panel has it. Wide (`sm` and up): shown in the header.
      expect(classes).toContain('hidden');
      expect(classes).toContain('sm:inline-flex');
      expect(classes).not.toContain('inline-flex');
      // The admin panel link stays at every width.
      const admin = screen.getByRole('link', { name: messages[locale].nav.admin });
      expect(admin).toHaveAttribute('href', '/admin');
      expect(admin.className.split(/\s+/)).not.toContain('hidden');
    }
  );

  it('keeps the header account link at every width where MobileNav is not rendered', () => {
    auth.session = adminSession;
    nav.pathname = '/login';

    const mobile = renderWithIntl(<MobileNav />, { locale: 'en' });
    expect(document.querySelector('nav')).toBeNull();
    mobile.unmount();

    renderWithIntl(<UserMenu />, { locale: 'en' });
    const classes = screen
      .getByRole('link', { name: messages.en.nav.account })
      .className.split(/\s+/);
    expect(classes).toContain('inline-flex');
    expect(classes).not.toContain('hidden');
    nav.pathname = '/categories';
  });
});
