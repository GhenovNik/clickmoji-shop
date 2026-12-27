import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';
import { matchRemotePattern } from 'next/dist/shared/lib/match-remote-pattern';
import { pictureSrc } from './picture-src';

const app = 'https://3kv5vvupx6.ufs.sh/f/pear.webp';
const optimized = (src: string) =>
  (nextConfig.images?.remotePatterns ?? []).some((p) => matchRemotePattern(p, new URL(src)));

describe('pictureSrc (AGE-997, AC-13)', () => {
  it.each([
    ['plain legacy', 'https://utfs.io/f/pear.webp'],
    ['app host', app],
  ])('%s: gives an address the optimizer accepts', (_, src) => {
    expect(pictureSrc(src)).toBe(app);
    expect(optimized(pictureSrc(src)!)).toBe(true);
  });

  it.each([
    ['signed', 'https://utfs.io/f/pear.webp?signature=old'],
    ['leading space', ' https://utfs.io/f/pear.webp'],
    ['trailing space', 'https://utfs.io/f/pear.webp '],
    ['leading tab', '\thttps://utfs.io/f/pear.webp'],
    ['trailing line break', 'https://utfs.io/f/pear.webp\n'],
    ['tab inside the name', 'https://utfs.io/f/pe\tar.webp'],
    ['tab inside the scheme', 'ht\ttps://utfs.io/f/pear.webp'],
    ['upper case', 'HTTPS://UTFS.IO/f/pear.webp'],
    ['explicit port', 'https://utfs.io:443/f/pear.webp'],
    ['trailing slash', 'https://utfs.io/f/pear.webp/'],
    ['fragment', 'https://utfs.io/f/pear.webp#x'],
    ['escaped', 'https://utfs.io/f/pe%61r.webp'],
    ['backslashes', 'https:\\\\utfs.io\\f\\pear.webp'],
    ['single slash', 'https:/utfs.io/f/pear.webp'],
    ['credentials', `https://${'user'}@utfs.io/f/pear.webp`],
    ['http', 'http://utfs.io/f/pear.webp'],
  ])('legacy host, %s: never reaches the optimizer', (_, src) => {
    expect(new URL(src).hostname).toBe('utfs.io');
    const shown = pictureSrc(src);
    expect(shown === null || optimized(shown)).toBe(true);
  });

  it('leaves local paths and other hosts as they are, and an empty value without a picture', () => {
    for (const src of [
      '/avatars/a.webp',
      'https://example.com/f/a.webp',
      'data:image/png;base64,AA',
    ])
      expect(pictureSrc(src)).toBe(src);
    for (const src of [null, undefined, '', '  ']) expect(pictureSrc(src)).toBeNull();
  });
});
