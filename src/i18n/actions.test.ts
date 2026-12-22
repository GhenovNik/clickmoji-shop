// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getRequestLocale } from '@/lib/auth-security';
import { setLocale } from './actions';

const store = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('next/headers', () => ({ cookies: async () => store }));

describe('the language choice (AGE-2095)', () => {
  beforeEach(() => store.set.mockClear());

  // The whole way of a choice: the saved cookie is what the next request is answered in.
  it.each(['ru', 'en', 'es'])(
    '%s is saved for a year and wins over the browser',
    async (choice) => {
      await setLocale(choice);
      expect(store.set.mock.calls.map(([name, value]) => [name, value])).toEqual([
        ['NEXT_LOCALE', choice],
      ]);
      const [[name, value, options]] = store.set.mock.calls;
      expect(options).toMatchObject({ path: '/', maxAge: 60 * 60 * 24 * 365 });
      const request = new Request('http://localhost/', {
        headers: { cookie: `${name}=${value}`, 'accept-language': 'en-US, ru;q=0.9' },
      });
      expect(getRequestLocale(request)).toBe(choice);
    }
  );

  it('ignores a language the interface does not have', async () => {
    await setLocale('fr');
    expect(store.set).not.toHaveBeenCalled();
  });
});
