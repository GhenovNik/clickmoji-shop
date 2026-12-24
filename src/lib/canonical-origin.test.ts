// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalOrigin, PRODUCTION_ORIGIN } from './canonical-origin';

// Built here: the repository allows no address with a password in a tracked file.
function withCredentials(address: string) {
  const url = new URL(address);
  url.username = 'user';
  url.password = 'secret';
  return url.href;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('canonicalOrigin', () => {
  it('is tested with an address that has credentials', () => {
    const { username, password } = new URL(withCredentials('https://shop.example/'));
    expect([username, password]).toEqual(['user', 'secret']);
  });

  it.each([
    ['https://shop.example', 'https://shop.example'],
    ['https://shop.example/', 'https://shop.example'],
    ['  https://Shop.Example  ', 'https://shop.example'],
    ['https://shop.example:8443/lists/1?token=x#part', 'https://shop.example:8443'],
    [withCredentials('https://shop.example/'), 'https://shop.example'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://127.0.0.1:3000/x', 'http://127.0.0.1:3000'],
    ['http://[::1]:3000', 'http://[::1]:3000'],
  ])('reads %j as %s', (value, origin) => {
    expect(canonicalOrigin(value)).toBe(origin);
  });

  it.each([
    '',
    '   ',
    'shop.example',
    'localhost:3000',
    '//shop.example',
    'https://',
    'https:shop.example',
    'https:\\\\shop.example',
    'https://shop.\nexample',
    'https://shop example',
    'https://shop.example:99999',
    'http://shop.example',
    'http://localhost.shop.example',
    'http://127.0.0.1.shop.example',
    'http://192.168.0.10:3000',
    'http://localhost@shop.example',
    'ftp://shop.example',
    'javascript:alert(1)',
    'data:text/html,x',
  ])('falls back to production for %j', (value) => {
    expect(canonicalOrigin(value)).toBe(PRODUCTION_ORIGIN);
  });

  it('falls back to production when the variable is not set', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', undefined);
    expect(canonicalOrigin()).toBe(PRODUCTION_ORIGIN);
  });
});

describe('robots and sitemap', () => {
  it('use the checked origin, not the raw variable', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', withCredentials('https://shop.example/lists/1?token=x#part'));
    const { default: robots } = await import('@/app/robots');
    const { default: sitemap } = await import('@/app/sitemap');

    expect(robots().sitemap).toBe('https://shop.example/sitemap.xml');
    expect(sitemap().map(({ url }) => url)).toEqual([
      'https://shop.example',
      'https://shop.example/categories',
    ]);
  });
});
