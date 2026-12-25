import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithIntl } from '@/test/intl';
import MobileNav from './MobileNav';

const auth = vi.hoisted(() => ({
  data: undefined as { user: { id: string; isGuest?: boolean } } | null | undefined,
  status: 'loading' as 'loading' | 'authenticated' | 'unauthenticated',
}));
const verification = vi.hoisted(() => ({ pending: false }));
const location = vi.hoisted(() => ({ pathname: '/history' }));
vi.mock('next/navigation', () => ({ usePathname: () => location.pathname }));
vi.mock('next-auth/react', () => ({ useSession: () => auth }));
vi.mock('@/providers/QueryProvider', () => ({
  useSessionVerificationPending: () => verification.pending,
}));

const VISITOR = ['/categories', '/login'];
const SHOPPER = ['/lists', '/categories', '/categories/favorites', '/history', '/account'];
const GUEST = ['/lists', '/categories', '/account'];
const links = () => screen.queryAllByRole('link').map((link) => link.getAttribute('href'));

beforeEach(() => {
  verification.pending = false;
  location.pathname = '/history';
});

describe('the bottom navigation', () => {
  it('keeps its bar and shows nobody’s links while the session is loading', () => {
    auth.data = undefined;
    auth.status = 'loading';
    renderWithIntl(<MobileNav />);

    expect(links()).toEqual([]);
    // The row that gives the bar its height stays.
    expect(screen.getByRole('navigation').firstElementChild?.className).toContain('h-16');
  });

  it('shows nobody’s links while a new session is being verified', () => {
    // After Start the client still answers "no session" until the guest is verified.
    auth.data = null;
    auth.status = 'unauthenticated';
    verification.pending = true;
    renderWithIntl(<MobileNav />);

    expect(links()).toEqual([]);
  });

  it.each([
    ['a confirmed visitor', null, 'unauthenticated', VISITOR],
    ['a guest', { user: { id: 'g', isGuest: true } }, 'authenticated', GUEST],
    ['an account', { user: { id: 'u' } }, 'authenticated', SHOPPER],
    ['an account whose session is read again', { user: { id: 'u' } }, 'loading', SHOPPER],
  ] as const)('shows %s the right links', (_who, data, status, expected) => {
    auth.data = data;
    auth.status = status;
    renderWithIntl(<MobileNav />);

    expect(links()).toEqual(expected);
  });

  it.each([
    ['ru', ['Мой список', 'Каталог', 'Аккаунт']],
    ['en', ['My list', 'Catalog', 'Account']],
    ['es', ['Mi lista', 'Catálogo', 'Cuenta']],
  ] as const)('names the sections of a guest in %s', (locale, names) => {
    auth.data = { user: { id: 'g', isGuest: true } };
    auth.status = 'authenticated';
    renderWithIntl(<MobileNav />, { locale });
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(names);
  });
});
