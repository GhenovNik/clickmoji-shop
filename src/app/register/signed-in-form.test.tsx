import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import Providers from '@/components/Providers';
import { renderWithIntl } from '@/test/intl';
import RegisterPage from './page';

// The real session provider: when the session changes, `Providers` mounts the page again, and the
// new page knows nothing about the registration that is under way (AGE-2106).

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const account = {
  user: { id: 'u', email: 'user@example.com', isGuest: false },
  expires: '2099-01-01T00:00:00.000Z',
};
let session: object;
let releaseSession: (() => void) | undefined;

beforeEach(() => {
  session = {};
  releaseSession = undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const path = new URL(input, 'http://localhost').pathname;
      if (path === '/api/auth/session') {
        const answer = session;
        if (Object.keys(answer).length)
          await new Promise<void>((resolve) => (releaseSession = resolve));
        return Response.json(answer);
      }
      if (path === '/api/auth/providers')
        return Response.json({ credentials: { id: 'credentials', type: 'credentials' } });
      if (path === '/api/auth/csrf') return Response.json({ csrfToken: 'x' });
      if (path === '/api/auth/register')
        return Response.json({ requiresEmailVerification: false, user: { id: 'u' } });
      if (path === '/api/auth/callback/credentials') {
        session = account;
        return Response.json({ url: 'http://localhost/' });
      }
      throw new Error(`unexpected request ${path}`);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

it('shows no empty form between the sign-in and the next screen', async () => {
  renderWithIntl(
    <Providers>
      <RegisterPage />
    </Providers>
  );
  const email = () => document.querySelector<HTMLInputElement>('#email');
  await waitFor(() => expect(email()).toBeEnabled());
  // The first answer about the session mounted the page again; from now on it stays.
  await act(async () => {});
  const seen: string[] = [];
  const look = () => {
    const field = email();
    if (field) seen.push(field.value);
  };
  fireEvent.change(email()!, { target: { value: 'user@example.com' } });
  for (const id of ['password', 'confirmPassword'])
    fireEvent.change(document.getElementById(id)!, { target: { value: 'password1' } });
  const observer = new MutationObserver(look);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  fireEvent.submit(document.querySelector('form')!);

  // The new session is slow: the form waits with its values.
  await waitFor(() => expect(releaseSession).toBeDefined());
  expect(email()).toHaveValue('user@example.com');
  await act(async () => releaseSession!());
  await waitFor(() => expect(router.push).toHaveBeenCalledWith('/'));
  look();
  observer.disconnect();

  expect(seen).not.toContain('');
  expect(screen.queryByLabelText('Электронная почта')).toBeNull();
});
