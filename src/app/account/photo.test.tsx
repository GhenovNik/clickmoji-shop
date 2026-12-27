import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WithQueryClient } from '@/test/with-query-client';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { PHOTO_ISSUES } from '@/lib/avatar-photo-format';
import { derivedAvatar } from '@/lib/avatars';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
const session = vi.hoisted(() => ({ status: 'authenticated', data: { user: { id: 'u1' } } }));
vi.mock('next-auth/react', () => ({
  useSession: () => session,
  signOut: vi.fn(),
  signIn: vi.fn(),
  getProviders: vi.fn(async () => null),
}));
// jsdom cannot decode or draw a picture; the real one runs in tests/e2e/account.spec.ts.
const preparePhoto = vi.hoisted(() => vi.fn());
vi.mock('@/components/account/prepare-photo', () => ({ preparePhoto }));

import AccountPage from './page';

const STORED = '/api/account/photo/stored';
const SAVED = '/api/account/photo/saved';
const text = messages.en.account;
const blob = (name: string) => new Blob([name], { type: 'image/jpeg' });
let requests: { method: string; url: string; body: unknown }[];
let answer: () => Response | Promise<Response>;
let addresses: string[];

function open(image: string | null = '/avatars/apple.webp') {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        requests.push({ method, url, body: init?.body });
        return answer();
      }
      return Response.json({
        user: {
          id: 'u1',
          email: 'user@example.com',
          name: 'Alice',
          image,
          role: 'USER',
          createdAt: '2026-11-20T10:00:00.000Z',
          hasPassword: true,
          hasGoogle: false,
          isGuest: false,
        },
      });
    })
  );
  const wrap = (l: Locale) => (
    <WithQueryClient>
      <NextIntlClientProvider locale={l} messages={messages[l]} timeZone="UTC">
        <AccountPage />
      </NextIntlClientProvider>
    </WithQueryClient>
  );
  const view = render(wrap('en'));
  return { ...view, switchTo: (l: Locale) => view.rerender(wrap(l)) };
}

const src = (scope: Element) =>
  scope.querySelector('img')!.getAttribute('src')!.replace(window.location.origin, '');
const dialog = () => screen.getByRole('dialog');
const button = (name: string) => within(dialog()).getByRole<HTMLButtonElement>('button', { name });
const radio = (name: string) => within(dialog()).getByRole<HTMLInputElement>('radio', { name });
const checked = () =>
  within(dialog())
    .getAllByRole<HTMLInputElement>('radio')
    .filter((input) => input.checked);
const preview = () => src(screen.getByTestId('avatar-preview'));
const onPage = () =>
  src(screen.getAllByRole('button', { name: text.avatar.change, hidden: true })[0]);
const choose = (name = 'photo.jpg') =>
  fireEvent.change(screen.getByTestId('avatar-file'), {
    target: { files: [new File(['x'], name)] },
  });
async function openChoice() {
  fireEvent.click(await screen.findByRole('button', { name: text.avatar.change }));
}
async function choosePhoto(name = 'one') {
  preparePhoto.mockResolvedValueOnce({ blob: blob(name) });
  const before = addresses.length;
  choose();
  await waitFor(() => expect(addresses).toHaveLength(before + 1));
  await waitFor(() => expect(preview()).toBe(addresses.at(-1)));
}

beforeEach(() => {
  answer = () => Response.json({ user: { image: SAVED } });
  preparePhoto.mockReset();
  addresses = [];
  Object.assign(URL, {
    createObjectURL: vi.fn(() => {
      addresses.push(`blob:photo-${addresses.length}`);
      return addresses.at(-1)!;
    }),
    revokeObjectURL: vi.fn(),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the own photo', () => {
  it('is shown first and sent only by Save, as the prepared picture', async () => {
    open();
    await openChoice();
    await choosePhoto();
    expect(checked()).toEqual([]);
    expect(within(dialog()).getByRole('status').textContent).toBe(text.avatar.photoChosen);
    expect(requests).toEqual([]);
    expect(onPage()).toBe('/avatars/apple.webp');

    fireEvent.click(button('Save'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests).toEqual([
      { method: 'PUT', url: '/api/account/photo', body: expect.any(Blob) },
    ]);
    expect(await (requests[0].body as Blob).text()).toBe('one');
    expect(onPage()).toBe(SAVED);
    expect(screen.getByText(text.avatar.saved)).toBeTruthy();
    // The focus is moved by an effect, which can run after the new view is on the screen.
    const opener = screen.getByRole('button', { name: text.avatar.change });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    // The memory of the preview is given back.
    expect(vi.mocked(URL.revokeObjectURL).mock.calls).toEqual([[addresses[0]]]);
  });

  it.each<[string, () => void]>([
    ['the cross', () => fireEvent.click(button('Close'))],
    ['Cancel', () => fireEvent.click(button('Cancel'))],
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['a press outside', () => fireEvent.click(dialog().parentElement!)],
  ])('is dropped by %s without a request', async (_how, close) => {
    open();
    await openChoice();
    await choosePhoto();
    close();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests).toEqual([]);
    expect(onPage()).toBe('/avatars/apple.webp');
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledWith(addresses[0]);
    await openChoice();
    expect(preview()).toBe('/avatars/apple.webp');
    expect(checked()).toHaveLength(1);
  });

  it('that is stored is the current one, and no character is marked', async () => {
    open(STORED);
    await openChoice();
    expect(preview()).toBe(STORED);
    expect(checked()).toEqual([]);
    expect(button('Save').disabled).toBe(true);
    fireEvent.click(radio('Milk'));
    answer = () => Response.json({ user: { image: '/avatars/milk.webp' } });
    fireEvent.click(button('Save'));
    await waitFor(() => expect(onPage()).toBe('/avatars/milk.webp'));
    expect(requests).toEqual([
      { method: 'PATCH', url: '/api/account', body: JSON.stringify({ avatar: 'milk' }) },
    ]);
  });

  it('that does not load gives its place to the character of the account, which is not chosen', async () => {
    open(STORED);
    await screen.findByRole('button', { name: text.avatar.change });
    const derived = `/avatars/${derivedAvatar('u1')}.webp`;
    fireEvent.error(document.querySelector('img')!);
    expect(onPage()).toBe(derived);
    // The choice asks for the photo once more.
    await openChoice();
    expect(preview()).toBe(STORED);
    fireEvent.error(screen.getByTestId('avatar-preview').querySelector('img')!);
    expect(preview()).toBe(derived);
    expect(checked()).toEqual([]);
    expect(button('Save').disabled).toBe(true);
    // Another photo is shown, not taken for the broken one.
    await choosePhoto();
    fireEvent.click(button('Save'));
    await waitFor(() => expect(onPage()).toBe(SAVED));
  });

  it('that is being sent is not shown as saved, and nothing can be pressed twice', async () => {
    let finish = (_response: Response) => {};
    answer = () => new Promise<Response>((resolve) => (finish = resolve));
    open();
    await openChoice();
    await choosePhoto();
    fireEvent.click(button('Save'));
    for (const name of [text.edit.saving, 'Cancel', 'Close', text.avatar.choosePhoto])
      expect(button(name).disabled).toBe(true);
    fireEvent.submit(document.querySelector('form')!);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(preview()).toBe(addresses[0]);
    expect(onPage()).toBe('/avatars/apple.webp');
    expect(screen.queryByText(text.avatar.saved)).toBeNull();
    await act(async () => finish(Response.json({ user: { image: SAVED } })));
    await waitFor(() => expect(onPage()).toBe(SAVED));
    expect(requests).toHaveLength(1);
  });

  it('gives way to a character that is chosen after it, and the other way round', async () => {
    open();
    await openChoice();
    await choosePhoto();
    fireEvent.click(radio('Milk'));
    expect(preview()).toBe('/avatars/milk.webp');
    expect(within(dialog()).getByRole('status').textContent).toBe('');
    await choosePhoto('two');
    expect(checked()).toEqual([]);
  });

  it('cannot be saved while it is prepared, and a late one does not replace a later choice', async () => {
    let finish = (_result: object) => {};
    preparePhoto.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    open();
    await openChoice();
    choose();
    expect(button(text.avatar.preparingPhoto).getAttribute('aria-busy')).toBe('true');
    expect(within(dialog()).getByRole('status').textContent).toBe(text.avatar.preparingPhoto);
    expect(button('Save').disabled).toBe(true);
    fireEvent.submit(document.querySelector('form')!);
    expect(requests).toEqual([]);

    fireEvent.click(radio('Milk'));
    expect(button('Save').disabled).toBe(false);
    await act(async () => finish({ blob: blob('late') }));
    expect(preview()).toBe('/avatars/milk.webp');
    expect(addresses).toEqual([]);

    // The same for a sheet that is closed in the meantime.
    choose();
    fireEvent.click(button('Cancel'));
    await act(async () => finish({ blob: blob('late') }));
    expect(addresses).toEqual([]);
  });

  it('that cannot be used says why in every language and changes nothing', async () => {
    const view = open();
    await openChoice();
    fireEvent.click(radio('Milk'));
    for (const issue of [
      'PHOTO_TYPE',
      'PHOTO_ANIMATED',
      'PHOTO_FILE_TOO_LARGE',
      'PHOTO_UNREADABLE',
    ] as const) {
      preparePhoto.mockResolvedValueOnce({ issue });
      choose();
      for (const l of ['en', 'ru', 'es', 'en'] as const) {
        view.switchTo(l);
        await waitFor(() =>
          expect(within(dialog()).getByRole('alert').textContent).toBe(
            messages[l].account.avatar.photoIssue[issue]
          )
        );
      }
      expect(preview()).toBe('/avatars/milk.webp');
      expect(radio('Milk').checked).toBe(true);
    }
    // Another choice takes the message away.
    fireEvent.click(radio('Egg'));
    expect(within(dialog()).queryByRole('alert')).toBeNull();
    expect(requests).toEqual([]);
  });

  it.each([...PHOTO_ISSUES, 'PHOTO_SAVE_FAILED', 'RATE_LIMITED', 'UNAUTHORIZED', 'nothing'])(
    'that the server refuses with %s stays in the open choice',
    async (code) => {
      const { avatar } = text;
      const { api } = messages.en;
      const known = PHOTO_ISSUES.find((issue) => issue === code);
      const expected = known
        ? avatar.photoIssue[known]
        : ({ RATE_LIMITED: api.rateLimited, UNAUTHORIZED: api.errors.unauthorized }[code] ??
          avatar.photoSaveFailed);
      const status = { RATE_LIMITED: 429, UNAUTHORIZED: 401 }[code] ?? 413;
      answer = () =>
        code === 'nothing'
          ? new Response('<html>', { status })
          : Response.json({ code }, { status });
      open();
      await openChoice();
      await choosePhoto();
      fireEvent.click(button('Save'));
      expect((await within(dialog()).findByRole('alert')).textContent).toBe(expected);
      expect(preview()).toBe(addresses[0]);
      expect(onPage()).toBe('/avatars/apple.webp');
      // It can be sent again.
      answer = () => Response.json({ user: { image: SAVED } });
      fireEvent.click(button('Save'));
      await waitFor(() => expect(onPage()).toBe(SAVED));
    }
  );

  it('is not taken for saved without the answer of the server', async () => {
    open();
    await openChoice();
    await choosePhoto();
    for (const broken of [
      () => Response.json({ user: {} }),
      () => Promise.reject(new TypeError('offline')),
    ]) {
      answer = broken;
      fireEvent.click(button('Save'));
      expect((await within(dialog()).findByRole('alert')).textContent).toBe(
        text.avatar.photoSaveFailed
      );
    }
    expect(onPage()).toBe('/avatars/apple.webp');
  });
});
