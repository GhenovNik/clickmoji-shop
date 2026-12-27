import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WithQueryClient } from '@/test/with-query-client';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { AVATAR_KEYS, avatarPath, derivedAvatar } from '@/lib/avatars';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
// The picture in the session is old on purpose: the page shows the one of the profile.
const session = vi.hoisted(() => ({
  status: 'authenticated',
  data: { user: { id: 'u1', image: '/avatars/toast.webp' } },
}));
vi.mock('next-auth/react', () => ({
  useSession: () => session,
  signOut: vi.fn(),
  signIn: vi.fn(),
  getProviders: vi.fn(async () => null),
}));

import AccountPage from './page';

const GOOGLE = 'https://lh3.example.test/a.png';
const text = messages.en.account;
let requests: { method: string; url: string; body: unknown }[];
let answer: () => Response | Promise<Response>;

function open(profile: object = {}, locale: Locale = 'en') {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET')
        return Response.json({
          user: {
            id: 'u1',
            email: 'user@example.com',
            name: 'Alice',
            image: '/avatars/apple.webp',
            role: 'USER',
            createdAt: '2026-11-20T10:00:00.000Z',
            hasPassword: true,
            hasGoogle: false,
            isGuest: false,
            ...profile,
          },
        });
      requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return answer();
    })
  );
  const wrap = (l: Locale) => (
    <WithQueryClient>
      <NextIntlClientProvider locale={l} messages={messages[l]} timeZone="UTC">
        <AccountPage />
      </NextIntlClientProvider>
    </WithQueryClient>
  );
  const view = render(wrap(locale));
  return { ...view, switchTo: (l: Locale) => view.rerender(wrap(l)) };
}

const src = (scope: Element) => scope.querySelector('img')!.src.replace(window.location.origin, '');
const dialog = () => screen.getByRole('dialog');
const button = (name: string) => within(dialog()).getByRole('button', { name });
const radio = (name: string) => within(dialog()).getByRole<HTMLInputElement>('radio', { name });
const checked = () =>
  within(dialog())
    .getAllByRole<HTMLInputElement>('radio')
    .filter((input) => input.checked)
    .map((input) => input.value);
const preview = () => src(screen.getByTestId('avatar-preview'));

/** Opens the choice in one of the two ways and gives the control that has to get the focus back. */
const ways = {
  avatar: async () => {
    const opener = await screen.findByRole('button', { name: text.avatar.change });
    fireEvent.click(opener);
    return () => opener;
  },
  'the profile sheet': async () => {
    fireEvent.click(await screen.findByRole('button', { name: text.menu.editProfile }));
    fireEvent.click(button(text.avatar.change));
    return () => button(text.avatar.change);
  },
};
const closings: [string, () => void][] = [
  ['the cross', () => fireEvent.click(button('Close'))],
  ['Cancel', () => fireEvent.click(button('Cancel'))],
  ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
  ['a press outside', () => fireEvent.click(dialog().parentElement!)],
];

beforeEach(() => {
  answer = () => Response.json({ user: { image: '/avatars/cheese.webp' } });
});
afterEach(() => vi.unstubAllGlobals());

describe('the avatar on the page', () => {
  it.each([
    ['the stored character', '/avatars/apple.webp', '/avatars/apple.webp'],
    ['the picture of Google', GOOGLE, GOOGLE],
    ['the character of the id when nothing is stored', null, avatarPath(derivedAvatar('u1'))],
  ])('is %s and opening the page asks for no change', async (_title, image, shown) => {
    open({ image });
    expect(src(await screen.findByRole('button', { name: text.avatar.change }))).toBe(shown);
    expect(requests).toEqual([]);
  });

  it('is only a picture for a guest', async () => {
    open({ isGuest: true, name: null, image: '/avatars/egg.webp' });
    await screen.findByText(text.profile.signInMethodGuest);
    expect(src(document.body)).toBe('/avatars/egg.webp');
    expect(screen.queryByRole('button', { name: text.avatar.change })).toBeNull();
    expect(document.querySelector('.lucide-camera')).toBeNull();
  });
});

describe.each(Object.entries(ways))('the choice opened by %s', (way, openChoice) => {
  it.each(closings)('is closed by %s without a request or a change', async (_how, close) => {
    open();
    const opener = await openChoice();
    fireEvent.click(radio('Cheese'));
    expect(preview()).toBe('/avatars/cheese.webp');
    close();

    expect(screen.queryByRole('radio')).toBeNull();
    expect(document.activeElement).toBe(opener());
    expect(requests).toEqual([]);
    const page = screen.getAllByRole('button', { name: text.avatar.change, hidden: true })[0];
    expect(src(page)).toBe('/avatars/apple.webp');
    // The next choice starts from the stored avatar again.
    fireEvent.click(opener());
    expect(checked()).toEqual(['apple']);
    expect(preview()).toBe('/avatars/apple.webp');
  });

  it('saves the key and shows the stored picture', async () => {
    open();
    const opener = await openChoice();
    fireEvent.click(radio('Cheese'));
    fireEvent.click(button('Save'));

    await waitFor(() => expect(screen.queryByRole('radio')).toBeNull());
    expect(requests).toEqual([
      { method: 'PATCH', url: '/api/account', body: { avatar: 'cheese' } },
    ]);
    expect(src(opener())).toBe('/avatars/cheese.webp');
    // The focus is moved by an effect, which can run after the new view is on the screen.
    await waitFor(() => expect(document.activeElement).toBe(opener()));
    // The page behind the sheet has it too.
    if (way !== 'avatar') fireEvent.keyDown(window, { key: 'Escape' });
    expect(src(screen.getByRole('button', { name: text.avatar.change }))).toBe(
      '/avatars/cheese.webp'
    );
    expect(screen.getByText(text.avatar.saved)).toBeTruthy();
  });

  it('stays open while the answer is on its way, and after a refusal', async () => {
    let refuse = (_response: Response) => {};
    answer = () => new Promise<Response>((resolve) => (refuse = resolve));
    const view = open();
    await openChoice();
    fireEvent.click(radio('Cheese'));
    fireEvent.click(button('Save'));
    closings.forEach(([, close]) => close());
    expect(radio('Cheese').closest('fieldset')!.disabled).toBe(true);
    expect(requests).toHaveLength(1);

    refuse(Response.json({ code: 'AVATAR_INVALID' }, { status: 400 }));
    expect((await screen.findByRole('alert')).textContent).toBe(text.avatar.invalid);
    expect(checked()).toEqual(['cheese']);
    view.switchTo('es');
    expect(screen.getByRole('alert').textContent).toBe(messages.es.account.avatar.invalid);
  });

  it.each([
    ['an answer without a picture', () => Response.json({ user: {} })],
    ['a failed connection', () => Promise.reject(new TypeError('offline'))],
  ])('does not take %s for a saved avatar', async (_title, broken) => {
    answer = broken;
    open();
    await openChoice();
    fireEvent.click(radio('Cheese'));
    fireEvent.click(button('Save'));
    expect((await screen.findByRole('alert')).textContent).toBe(
      messages.en.api.account.profileUpdateFailed
    );
    expect(screen.queryByText(text.avatar.saved)).toBeNull();
  });
});

describe('the twelve characters', () => {
  it.each(['ru', 'en', 'es'] as const)('have their names in %s', async (l) => {
    open({}, l);
    const { avatar } = messages[l].account;
    fireEvent.click(await screen.findByRole('button', { name: avatar.change }));
    expect(dialog().getAttribute('aria-label')).toBe(avatar.title);
    expect(
      within(dialog())
        .getAllByRole('radio')
        .map((input) => input.getAttribute('aria-label'))
    ).toEqual(AVATAR_KEYS.map((key) => avatar.names[key]));
    expect(new Set(Object.values(avatar.names)).size).toBe(12);
  });

  it('mark the chosen one with a sign and not with a colour only', async () => {
    open();
    await ways.avatar();
    const signs = () =>
      within(dialog())
        .getAllByRole<HTMLInputElement>('radio')
        .filter((input) => input.parentElement!.querySelector('.lucide-check'))
        .map((input) => input.value);
    expect(signs()).toEqual(['apple']);
    fireEvent.click(radio('Toast'));
    expect(signs()).toEqual(['toast']);
  });

  it('do not replace a picture of Google until one is chosen', async () => {
    open({ image: GOOGLE });
    await ways.avatar();
    expect(checked()).toEqual([]);
    expect(preview()).toBe(GOOGLE);
    expect(button('Save')).toHaveProperty('disabled', true);
    fireEvent.submit(document.querySelector('form')!);
    expect(requests).toEqual([]);
    fireEvent.click(radio('Milk'));
    expect(button('Save')).toHaveProperty('disabled', false);
  });
});

it('keeps the typed name while an avatar is chosen in the profile sheet', async () => {
  open();
  await ways['the profile sheet']();
  fireEvent.click(button('Cancel'));
  const name = () => within(dialog()).getByLabelText<HTMLInputElement>('Name');
  fireEvent.change(name(), { target: { value: 'Alice Cooper' } });
  fireEvent.click(button(text.avatar.change));
  fireEvent.click(radio('Cheese'));
  fireEvent.click(button('Save'));
  await waitFor(() => expect(screen.queryByRole('radio')).toBeNull());
  expect(name().value).toBe('Alice Cooper');
  expect(within(dialog()).getByText(text.avatar.saved)).toBeTruthy();

  answer = () => Response.json({ user: { name: 'Alice Cooper' } });
  fireEvent.click(button('Save'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  // The name and the new avatar are both on the page.
  expect(screen.getByText('Alice Cooper')).toBeTruthy();
  const avatar = screen.getByRole('button', { name: text.avatar.change });
  expect(src(avatar)).toBe('/avatars/cheese.webp');
  const row = screen.getByRole('button', { name: text.menu.editProfile });
  await waitFor(() => expect(document.activeElement).toBe(row));
});
