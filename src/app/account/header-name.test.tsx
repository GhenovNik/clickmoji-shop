import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { messages } from '@/i18n/messages';

// The real next-auth client and the real providers; only the network is replaced.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: vi.fn() }),
  usePathname: () => '/account',
}));
const nav = vi.hoisted(() => ({ push: vi.fn() }));

import Providers from '@/components/Providers';
import UserMenu from '@/components/UserMenu';
import AccountPage from './page';

const sessionOf = (name: string, id = 'u1') => ({
  user: { id, name, email: 'alice@example.com', role: 'USER', isGuest: false },
  expires: '2099-01-01T00:00:00.000Z',
});

let stored: string;
let onRefresh: () => Response | Promise<Response>;
let sent: string[];

beforeEach(() => {
  nav.push.mockClear();
  stored = 'Alice';
  sent = [];
  onRefresh = () => Response.json(sessionOf(stored));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      sent.push(`${method} ${url}`);
      if (url === '/api/account' && method === 'PATCH') {
        stored = JSON.parse(String(init?.body)).name;
        return Response.json({ user: { name: stored } });
      }
      if (url === '/api/account') {
        return Response.json({
          user: { ...sessionOf(stored).user, hasPassword: true, createdAt: '2026-11-20T10:00:00Z' },
        });
      }
      if (url.endsWith('/api/auth/session')) {
        return stored === 'Alice' ? Response.json(sessionOf(stored)) : onRefresh();
      }
      return Response.json({});
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const header = () => screen.getByRole('banner');

async function saveName(name: string) {
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <Providers>
        <header>
          <UserMenu />
        </header>
        <main>
          <AccountPage />
        </main>
      </Providers>
    </NextIntlClientProvider>
  );
  fireEvent.click(
    await screen.findByRole('button', { name: messages.en.account.menu.editProfile })
  );
  expect(within(header()).getByText('Alice')).toBeTruthy();
  const heading = screen.getByRole('heading', { level: 1, hidden: true });
  sent = [];
  fireEvent.change(document.getElementById('accountName')!, { target: { value: name } });
  fireEvent.submit(document.getElementById('accountName')!.closest('form')!);
  await waitFor(() => expect(sent.some((call) => call.endsWith('/api/auth/session'))).toBe(true));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

  // Whatever the refresh answers: the name is saved, the sheet is closed, the page stayed.
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(within(screen.getByRole('main')).getByText(name)).toBeTruthy();
  expect(screen.getByText(messages.en.account.edit.saved)).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1 })).toBe(heading);
  expect(within(header()).getByRole('button', { name: messages.en.nav.logout })).toBeTruthy();
  expect(nav.push).not.toHaveBeenCalled();
}

describe('the name in the header after it was changed', () => {
  it('is the one of the server at once, and the page is not loaded again', async () => {
    onRefresh = () => Response.json(sessionOf('Bob of the server'));
    await saveName('Bob');
    expect(within(header()).getByText('Bob of the server')).toBeTruthy();
    // The refresh only reads: no `update` of the session is sent.
    expect(sent).toEqual(['PATCH /api/account', 'GET /api/auth/session']);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['an error of the server', () => Response.json({}, { status: 500 })],
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer that is not JSON', () => new Response('<html>')],
    ['an answer without a session', () => Response.json({})],
    ['the session of somebody else', () => Response.json(sessionOf('Eve', 'u2'))],
    ['no answer', () => new Promise<Response>(() => {})],
  ])('stays as it was after %s, and the saved name stays too', async (_title, answer) => {
    onRefresh = answer;
    await saveName('Bob');
    expect(within(header()).getByText('Alice')).toBeTruthy();
  });
});
