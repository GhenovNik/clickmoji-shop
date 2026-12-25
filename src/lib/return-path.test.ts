import { describe, expect, it } from 'vitest';
import { buildVerificationEmail } from './email';
import { returnPath, withReturnPath } from './return-path';

describe('the return address', () => {
  it.each(['/', '/lists/l1', '/categories/c1/products?listId=l1&q=a%26b#top'])(
    'keeps %s',
    (path) => {
      expect(returnPath(path)).toBe(path);
    }
  );

  it('takes 512 characters and not 513, counted after the encoding', () => {
    expect(returnPath(`/${'a'.repeat(511)}`)).toHaveLength(512);
    expect(returnPath(`/${'a'.repeat(512)}`)).toBeNull();
    expect(returnPath(`/${'я'.repeat(200)}`)).toBeNull();
  });

  it.each([
    undefined,
    null,
    '',
    7,
    {},
    ['/lists'],
    'lists',
    'https://evil.example/',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/.//evil.example',
  ])('is no address: %j', (value) => {
    expect(returnPath(value)).toBeNull();
  });

  it('survives its own query', () => {
    const address = '/categories/c1/products?listId=l1&q=a%26b';
    for (const path of ['/login', '/login?registered=verify']) {
      const url = new URL(withReturnPath(path, address), 'http://localhost');
      expect(url.searchParams.get('callbackUrl')).toBe(address);
    }
    expect(withReturnPath('/login', null)).toBe('/login');
  });

  it('adds only itself to the letter, and nothing when there is none', () => {
    const request = { email: 'a@example.test', token: 'tok', locale: 'en' as const };
    const plain = buildVerificationEmail(request);
    const letter = buildVerificationEmail({ ...request, returnTo: '/lists/l1?a="b"' });
    expect(plain.text).not.toContain('callbackUrl');
    const added = '&callbackUrl=%2Flists%2Fl1%3Fa%3D%22b%22';
    expect(letter.text.replace(added, '')).toBe(plain.text);
    expect(letter.html.replaceAll(added, '')).toBe(plain.html);
  });
});
