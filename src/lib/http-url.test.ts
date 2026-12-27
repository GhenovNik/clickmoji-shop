import { describe, expect, it } from 'vitest';
import { currentPictureUrl } from './http-url';

describe('currentPictureUrl', () => {
  it('changes only the host of a plain legacy picture, keeping the exact key', () => {
    expect(currentPictureUrl('https://utfs.io/f/A9-_.~x.webp')).toBe(
      'https://3kv5vvupx6.ufs.sh/f/A9-_.~x.webp'
    );
  });

  it.each([
    'https://3kv5vvupx6.ufs.sh/f/a',
    'https://example.org/f/a',
    'http://utfs.io/f/a',
    'https://utfs.io:443/f/a',
    'https://utfs.io/f/a?x=1',
    'https://utfs.io/f/a#fragment',
    'https://utfs.io/f/a/b',
    'https://utfs.io/f/%61',
    'https://utfs.io/f/',
    '/api/personal-emoji/token',
    '',
    null,
  ])('keeps %s unchanged', (url) => {
    expect(currentPictureUrl(url)).toBe(url);
  });
});
