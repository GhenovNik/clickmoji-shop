import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WithQueryClient } from '@/test/with-query-client';
import { getProviders, signIn, signOut } from 'next-auth/react';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { decodeQr } from '@/test/decode-qr';

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => nav }));
// The name in the session is old on purpose: the page shows the one of the profile.
const signedIn = vi.hoisted(() => ({
  status: 'authenticated',
  data: { user: { id: 'u1', name: 'JWT name' } } as object | null,
}));
const session = vi.hoisted(() => ({ current: signedIn }));
vi.mock('next-auth/react', () => ({
  useSession: () => session.current,
  signOut: vi.fn(async () => undefined),
  signIn: vi.fn(),
  getProviders: vi.fn(async () => ({ google: { id: 'google' } })),
}));

import AccountPage from './page';

const ORIGIN = 'https://shop.example';
const PASSWORD_ACCOUNT = {
  hasPassword: true,
  hasGoogle: false,
  isGuest: false,
  isOnlyAdmin: false,
};
const GOOGLE_ACCOUNT = { ...PASSWORD_ACCOUNT, hasPassword: false, hasGoogle: true };
const ONLY_ADMIN = { ...PASSWORD_ACCOUNT, role: 'ADMIN', isOnlyAdmin: true };
const GUEST = { ...PASSWORD_ACCOUNT, hasPassword: false, isGuest: true, name: null };

type Answer = () => Response | Promise<Response>;
let requests: { method: string; url: string; body: unknown }[];

function serve(
  profile: object,
  answers: Partial<Record<'PATCH' | 'DELETE' | 'POST', Answer>> = {}
) {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET') as 'GET' | 'PATCH' | 'DELETE' | 'POST';
      if (method === 'GET') {
        return Response.json({
          user: {
            id: 'u1',
            email: 'user@example.com',
            name: 'Alice',
            role: 'USER',
            createdAt: '2026-11-20T10:00:00.000Z',
            ...profile,
          },
        });
      }
      // A request without a body counts as well.
      requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return answers[method]?.() ?? Response.json({}, { status: 404 });
    })
  );
}

function open(locale: Locale = 'en') {
  const wrap = (l: Locale) => (
    <WithQueryClient>
      <NextIntlClientProvider locale={l} messages={messages[l]} timeZone="UTC">
        <AccountPage />
      </NextIntlClientProvider>
    </WithQueryClient>
  );
  const view = render(wrap(locale));
  return { switchTo: (l: Locale) => view.rerender(wrap(l)) };
}

type Row = 'editProfile' | 'access' | 'share' | 'remove';
const row = (name: Row, locale: Locale = 'en') =>
  screen.findByRole('button', { name: messages[locale].account.menu[name] });
async function openSheet(name: Row, locale: Locale = 'en') {
  const opener = await row(name, locale);
  fireEvent.click(opener);
  return { opener, dialog: await screen.findByRole('dialog') };
}
const type = (id: string, value: string) =>
  fireEvent.change(document.getElementById(id)!, { target: { value } });
const valueOf = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
const submit = (id: string) => fireEvent.submit(document.getElementById(id)!.closest('form')!);

const closings: [string, (dialog: HTMLElement) => void][] = [
  ['the cross', (d) => fireEvent.click(within(d).getByRole('button', { name: 'Close' }))],
  ['Cancel', (d) => fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }))],
  ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
  ['a press outside', (d) => fireEvent.click(d.parentElement!)],
];

beforeEach(() => {
  vi.clearAllMocks();
  session.current = signedIn;
  window.history.replaceState(null, '', '/account');
});
afterEach(() => vi.unstubAllGlobals());

describe('the rows of each kind of account (AC-1)', () => {
  it.each(['ru', 'en', 'es'] as const)(
    'are exactly the ones of the specification in %s',
    async (l) => {
      const menu = messages[l].account.menu;
      const products = messages[l].account.products.title;
      for (const [profile, expected] of [
        [PASSWORD_ACCOUNT, [menu.editProfile, menu.access, products, menu.share, menu.remove]],
        [GOOGLE_ACCOUNT, [menu.editProfile, menu.access, products, menu.share, menu.remove]],
        [ONLY_ADMIN, [menu.editProfile, menu.access, products, menu.share]],
        [GUEST, [menu.share]],
      ] as const) {
        serve(profile);
        const wrapper = render(
          <WithQueryClient>
            <NextIntlClientProvider locale={l} messages={messages[l]} timeZone="UTC">
              <AccountPage />
            </NextIntlClientProvider>
          </WithQueryClient>
        );
        await row('share', l);
        // The avatar is a button for an account and only a picture for a guest (AGE-2111, PR 2).
        const isGuest = profile.isGuest;
        const change = messages[l].account.avatar.change;
        expect(
          screen
            .getAllByRole('button')
            .map((button) => button.getAttribute('aria-label') ?? button.textContent)
        ).toEqual(isGuest ? expected : [change, ...expected]);
        expect(document.querySelectorAll('img')).toHaveLength(1);
        expect(document.querySelector('input, form')).toBeNull();
        expect(screen.queryByText('JWT name')).toBeNull();
        expect(screen.queryAllByText(messages[l].account.delete.onlyAdmin)).toHaveLength(
          'role' in profile ? 1 : 0
        );
        expect(
          screen.queryAllByRole('link', { name: messages[l].guest.offer.create })
        ).toHaveLength(isGuest ? 1 : 0);
        expect(screen.queryAllByText('user@example.com')).toHaveLength(isGuest ? 0 : 1);
        expect(
          screen.getByText(isGuest ? messages[l].account.profile.signInMethodGuest : 'Alice')
        ).toBeTruthy();
        wrapper.unmount();
      }
    }
  );

  it('says that an account has no name', async () => {
    serve({ ...PASSWORD_ACCOUNT, name: null });
    open();
    expect(await screen.findByText(messages.en.account.menu.nameMissing)).toBeTruthy();
  });
});

describe('closing a sheet (AC-3)', () => {
  const forms: [Row, object, string, string][] = [
    ['remove', PASSWORD_ACCOUNT, 'deletePassword', ''],
    ['remove', GOOGLE_ACCOUNT, 'deleteConfirmation', ''],
    ['editProfile', PASSWORD_ACCOUNT, 'accountName', 'Alice'],
    ['access', PASSWORD_ACCOUNT, 'currentPassword', ''],
  ];
  it.each(forms.flatMap((form) => closings.map(([how, close]) => [...form, how, close] as const)))(
    '%s %o: drops the text of #%s (back to %j) by %s',
    async (name, profile, id, initial, _how, close) => {
      serve(profile);
      open();
      const { opener, dialog } = await openSheet(name);
      expect(valueOf(id)).toBe(initial);
      type(id, 'delete');
      close(dialog);

      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(requests).toEqual([]);
      await openSheet(name);
      expect(valueOf(id)).toBe(initial);
    }
  );

  it('says that the account is deleted although the page is mounted again', async () => {
    serve(PASSWORD_ACCOUNT, { DELETE: () => Response.json({ success: true }) });
    const page = (key: string) => (
      <WithQueryClient>
        <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
          <AccountPage key={key} />
        </NextIntlClientProvider>
      </WithQueryClient>
    );
    const view = render(page('before'));
    // What QueryProvider does when the identity changes.
    vi.mocked(signOut).mockImplementationOnce((async () => {
      session.current = { status: 'unauthenticated', data: null };
      view.rerender(page('after'));
    }) as never);
    await openSheet('remove');
    type('deletePassword', 'secret');
    submit('deletePassword');

    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    await act(async () => undefined);
    expect(new Set(nav.push.mock.calls.flat())).toEqual(new Set(['/login?deleted=true']));
    expect(document.body.textContent).toBe(messages.en.common.loading);
  });

  it('drops the error too', async () => {
    serve(PASSWORD_ACCOUNT, {
      DELETE: () => Response.json({ code: 'INCORRECT_PASSWORD' }, { status: 400 }),
    });
    open();
    await openSheet('remove');
    type('deletePassword', 'wrong');
    submit('deletePassword');
    await screen.findByRole('alert');
    // The sheet listens to the key again only after the effects of the last answer.
    await act(async () => undefined);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await openSheet('remove');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['remove', 'DELETE', 'deletePassword', 'secret'],
    ['editProfile', 'PATCH', 'accountName', 'Bob'],
  ] as const)(
    '%s: waits for a running request and sends it once',
    async (name, method, id, value) => {
      let answer!: (response: Response) => void;
      serve(PASSWORD_ACCOUNT, {
        [method]: () => new Promise<Response>((resolve) => (answer = resolve)),
      });
      open();
      const { dialog } = await openSheet(name);
      type(id, value);
      submit(id);
      submit(id);
      for (const [, close] of closings) {
        close(dialog);
        expect(screen.getByRole('dialog')).toBe(dialog);
      }
      expect(requests).toHaveLength(1);
      await act(async () => answer(Response.json({}, { status: 500 })));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  );

  it('keeps the deletion button disabled while the field is empty', async () => {
    serve(PASSWORD_ACCOUNT);
    open();
    const { dialog } = await openSheet('remove');
    const button = within(dialog).getByRole('button', {
      name: messages.en.account.delete.submit,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    type('deletePassword', '   ');
    expect(button.disabled).toBe(true);
    submit('deletePassword');
    expect(requests).toEqual([]);
    type('deletePassword', 'x');
    expect(button.disabled).toBe(false);
  });
});

describe('the own name (FR-2)', () => {
  it('shows the saved name without a reload, and says so in the current language', async () => {
    serve(PASSWORD_ACCOUNT, { PATCH: () => Response.json({ user: { name: 'Боб' } }) });
    const view = open('en');
    const { opener, dialog } = await openSheet('editProfile');
    expect(within(dialog).getByText('user@example.com').tagName).toBe('DD');
    expect(within(dialog).getByText('November 20, 2026').tagName).toBe('DD');
    expect(within(dialog).getAllByRole('textbox')).toHaveLength(1);
    type('accountName', '  Боб ');
    submit('accountName');

    expect(await screen.findByText('Боб')).toBeTruthy();
    expect(screen.queryByText('Alice')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    // The focus is moved by an effect, which can run after the sheet has gone.
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(requests).toEqual([{ method: 'PATCH', url: '/api/account', body: { name: 'Боб' } }]);
    expect(screen.getByText('Name saved.')).toBeTruthy();
    view.switchTo('es');
    expect(screen.getByText('Nombre guardado.')).toBeTruthy();
    view.switchTo('ru');
    expect(screen.getByText('Имя сохранено.')).toBeTruthy();
  });

  it.each([
    ['', 'required'],
    ['a'.repeat(81), 'tooLong'],
    ['a\u202Eb', 'controlCharacter'],
  ] as const)('refuses %j here and translates the reason', async (value, issue) => {
    serve(PASSWORD_ACCOUNT);
    const view = open('ru');
    await openSheet('editProfile', 'ru');
    type('accountName', value);
    submit('accountName');
    const text = (l: Locale) => messages[l].account.edit.nameIssue[issue].replace('{max}', '80');
    expect(screen.getByRole('alert').textContent).toBe(text('ru'));
    view.switchTo('es');
    expect(screen.getByRole('alert').textContent).toBe(text('es'));
    expect(requests).toEqual([]);
  });

  it.each([
    [
      'a refusal of the server',
      () => Response.json({ code: 'PROFILE_UPDATE_FAILED' }, { status: 500 }),
    ],
    ['no network', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a page instead of an answer', () => new Response('<html>')],
    ['an answer without the name', () => Response.json({})],
  ])('keeps the typed text and the old name after %s', async (_title, answer) => {
    serve(PASSWORD_ACCOUNT, { PATCH: answer });
    const view = open('en');
    await openSheet('editProfile');
    type('accountName', 'Bob');
    submit('accountName');
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        messages.en.api.account.profileUpdateFailed
      )
    );
    view.switchTo('ru');
    expect(screen.getByRole('alert').textContent).toBe(messages.ru.api.account.profileUpdateFailed);
    expect(valueOf('accountName')).toBe('Bob');
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.queryByText(messages.ru.account.edit.saved)).toBeNull();
  });
});

describe('sign-in and password (FR-4)', () => {
  it('closes after the change; the confirmation stays and follows the language', async () => {
    serve(PASSWORD_ACCOUNT, { POST: () => Response.json({ success: true, message: 'Updated' }) });
    const view = open('en');
    const { opener } = await openSheet('access');
    type('currentPassword', 'OldPass123');
    type('newPassword', 'NewPass456');
    type('confirmNewPassword', 'NewPass456');
    submit('newPassword');
    expect(await screen.findByText(messages.en.account.password.success)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(opener));
    view.switchTo('ru');
    expect(screen.getByText(messages.ru.account.password.success)).toBeTruthy();
  });

  it('explains the Google sign-in instead of a password form', async () => {
    serve(GOOGLE_ACCOUNT);
    open();
    const { dialog } = await openSheet('access');
    expect(within(dialog).getByText(messages.en.account.password.googleNoticeBody)).toBeTruthy();
    expect(within(dialog).getByText(messages.en.account.google.linked)).toBeTruthy();
    expect(dialog.querySelector('input')).toBeNull();
  });

  it.each([
    ['expired', 'expired'],
    ['unverified', 'unverified'],
    ['email-mismatch', 'emailMismatch'],
    ['conflict', 'conflict'],
    ['failed', 'failed'],
  ] as const)('shows the return from Google with %s, nothing opened by hand', async (code, key) => {
    window.history.replaceState(null, '', `/account?google=${code}`);
    serve(PASSWORD_ACCOUNT);
    const view = open('en');
    expect((await screen.findByRole('alert')).textContent).toBe(messages.en.account.google[key]);
    expect(screen.queryByRole('dialog')).toBeNull();
    view.switchTo('ru');
    expect(screen.getByRole('alert').textContent).toBe(messages.ru.account.google[key]);
  });

  it('confirms a link only when the profile has it', async () => {
    window.history.replaceState(null, '', '/account?google=linked');
    serve(GOOGLE_ACCOUNT);
    const { unmount } = render(
      <WithQueryClient>
        <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
          <AccountPage />
        </NextIntlClientProvider>
      </WithQueryClient>
    );
    expect(await screen.findByText(messages.en.account.google.linked)).toBeTruthy();
    unmount();
    serve(PASSWORD_ACCOUNT);
    open();
    await row('access');
    expect(screen.queryByText(messages.en.account.google.linked)).toBeNull();
  });

  it.each(['constructor', 'nonsense', ''])('ignores ?google=%s', async (value) => {
    window.history.replaceState(null, '', `/account?google=${value}`);
    serve(PASSWORD_ACCOUNT);
    open();
    await row('access');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('replaces the old result when linking starts, and keeps a failure in the sheet', async () => {
    window.history.replaceState(null, '', '/account?google=expired');
    vi.mocked(signIn).mockRejectedValue(new Error('offline'));
    serve(PASSWORD_ACCOUNT);
    open();
    const { dialog } = await openSheet('access');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Link Google' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      messages.en.account.google.failed
    );
    expect(screen.queryByText(messages.en.account.google.expired)).toBeNull();
    expect(vi.mocked(signIn).mock.calls[0][0]).toBe('google');
  });

  it('has no Google section when Google is off and not linked', async () => {
    vi.mocked(getProviders).mockResolvedValueOnce({} as never);
    serve(PASSWORD_ACCOUNT);
    open();
    const { dialog } = await openSheet('access');
    expect(within(dialog).queryByText('Google')).toBeNull();
  });
});

describe('sharing the application (AC-6)', () => {
  const writeText = vi.fn();
  const share = vi.fn();
  const define = (name: 'clipboard' | 'share', value: unknown) =>
    Object.defineProperty(navigator, name, { configurable: true, value });
  const button = (name: 'native' | 'copy') =>
    screen.queryByRole('button', { name: messages.en.account.share[name] });

  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    share.mockReset().mockResolvedValue(undefined);
    define('clipboard', { writeText });
    define('share', share);
    window.history.replaceState(null, '', '/account?listId=secret-list&google=failed#part');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', `${ORIGIN}/lists/1?token=x#part`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(navigator, 'share');
  });

  it.each([
    ['an account', PASSWORD_ACCOUNT],
    ['a guest', GUEST],
  ])('gives %s exactly the canonical address in every form', async (_title, profile) => {
    serve(profile);
    open();
    const { dialog } = await openSheet('share');
    const calls = vi.mocked(fetch).mock.calls.length;

    const svg = dialog.querySelector('svg[role="img"]')!;
    expect(await decodeQr(new XMLSerializer().serializeToString(svg))).toBe(ORIGIN);
    fireEvent.click(button('native')!);
    expect(share).toHaveBeenCalledExactlyOnceWith({ title: 'ClickMoji', url: ORIGIN });
    fireEvent.click(button('copy')!);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(ORIGIN);
    expect(await screen.findByText('Link copied.')).toBeTruthy();
    // The code and the copy need no server.
    expect(vi.mocked(fetch).mock.calls).toHaveLength(calls);
    expect(dialog.querySelector('img, image')).toBeNull();
  });

  it('has no button for a system menu that does not exist', async () => {
    define('share', undefined);
    serve(PASSWORD_ACCOUNT);
    open();
    await openSheet('share');
    expect(button('native')).toBeNull();
    expect(button('copy')).toBeTruthy();
  });

  it('does not call a closed system menu an error', async () => {
    share.mockRejectedValue(new DOMException('closed', 'AbortError'));
    serve(PASSWORD_ACCOUNT);
    open();
    const { dialog } = await openSheet('share');
    await act(async () => fireEvent.click(button('native')!));
    expect(within(dialog).getByRole('status').textContent).toBe('');
  });

  it('explains another failure and leaves the copy button usable', async () => {
    share.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    serve(PASSWORD_ACCOUNT);
    const view = open();
    await openSheet('share');
    fireEvent.click(button('native')!);
    expect(await screen.findByText(messages.en.account.share.failed)).toBeTruthy();
    view.switchTo('ru');
    expect(screen.getByText(messages.ru.account.share.failed)).toBeTruthy();
    view.switchTo('en');
    fireEvent.click(button('copy')!);
    expect(await screen.findByText('Link copied.')).toBeTruthy();
    expect(screen.queryByText(messages.en.account.share.failed)).toBeNull();
  });

  it.each([
    ['refused', () => writeText.mockRejectedValue(new DOMException('no', 'NotAllowedError'))],
    ['missing', () => define('clipboard', undefined)],
  ])(
    'shows the address selected for manual copying when the clipboard is %s',
    async (_t, arrange) => {
      arrange();
      serve(PASSWORD_ACCOUNT);
      open();
      await openSheet('share');
      expect(screen.queryByTestId('share-address')).toBeNull();
      fireEvent.click(button('copy')!);
      const address = await screen.findByTestId('share-address');
      expect(address.textContent).toBe(ORIGIN);
      // An effect selects the address after it appears.
      await waitFor(() => expect(window.getSelection()?.toString()).toBe(ORIGIN));
      expect(screen.queryByText('Link copied.')).toBeNull();
    }
  );
});
