import { describe, expect, it } from 'vitest';
import {
  canonicalStoredImageKey,
  canonicalStoredImageUrl,
  isClaimableStoredFileKey,
  storedImageUrlText,
} from './stored-image-references';

// The reference set and its matching run in PostgreSQL; these are the rules both sides must share.
// The database-backed parity and reference tests are in stored-image-deletion.integration.test.ts.

describe('storedImageUrlText', () => {
  it('drops tab and line breaks and decodes unreserved escapes only', () => {
    expect(storedImageUrlText('https://cdn.example/f/a%2Db\t%0Ac.webp')).toBe(
      'https://cdn.example/f/a-b%0Ac.webp'
    );
    expect(storedImageUrlText('https://cdn.example/f/%C3%A9.webp')).toBe(
      'https://cdn.example/f/%C3%A9.webp'
    );
    expect(storedImageUrlText('https://cdn.example/f/a%2Fb%3Fc%23d.webp')).toBe(
      'https://cdn.example/f/a%2Fb%3Fc%23d.webp'
    );
  });

  it('cuts the query and the fragment at their literal delimiter, before decoding', () => {
    expect(storedImageUrlText('https://utfs.io/f/abc.webp?x=%41#frag')).toBe(
      'https://utfs.io/f/abc.webp'
    );
    expect(storedImageUrlText('https://utfs.io/f/abc.webp#a?b')).toBe('https://utfs.io/f/abc.webp');
  });
});

describe('isClaimableStoredFileKey', () => {
  it('accepts a long key of the storage alphabet that starts with a letter or digit', () => {
    expect(isClaimableStoredFileKey('0123456789abcdef')).toBe(true);
    expect(isClaimableStoredFileKey('r2-abcdef_~1.webp')).toBe(true);
  });

  it.each([
    '',
    'webp',
    '0123456789abcde',
    '.0123456789abcdef',
    'a b c d e f g h i j k l',
    'a/b/c/d/e/f/g/h/i/j/k',
    'abcdef0123456789%41',
    'abcdef0123456789?x',
    'abcdef0123456789#x',
  ])('refuses %j at the claim boundary', (key) => {
    expect(isClaimableStoredFileKey(key)).toBe(false);
  });

  it('builds the canonical URL of a key, and the key reads back from it', () => {
    const key = 'r2-abcdef_~1.webp';
    expect(canonicalStoredImageUrl(key)).toBe(`https://utfs.io/f/${key}`);
    expect(canonicalStoredImageKey(canonicalStoredImageUrl(key))).toBe(key);
  });
});

describe('canonicalStoredImageKey', () => {
  it.each([
    ['https://utfs.io/f/0123456789abcdef.webp', '0123456789abcdef.webp'],
    ['https://utfs.io:443/f/0123456789abcdef.webp', '0123456789abcdef.webp'],
    ['https://utfs.io/f/0123456789abcdef.webp?', '0123456789abcdef.webp'],
    ['https://3kv5vvupx6.ufs.sh/f/abc-123_DEF.webp', 'abc-123_DEF.webp'],
    // The host is matched in any letter case; the key keeps its case.
    ['https://UTFS.io/f/abc-123_DEF.webp', 'abc-123_DEF.webp'],
    ['https://3KV5VVUPX6.UFS.SH:443/f/abc-123_DEF.webp', 'abc-123_DEF.webp'],
    // A signed URL, a query or a fragment on a canonical URL: the same file.
    ['https://utfs.io/f/0123456789abcdef.webp?format=jpg', '0123456789abcdef.webp'],
    [
      'https://utfs.io/f/0123456789abcdef.webp?x-ut-signature=a%2Fb&expires=1#f',
      '0123456789abcdef.webp',
    ],
    ['https://utfs.io/f/0123456789abcdef.webp#image', '0123456789abcdef.webp'],
    ['https://utfs.io/f/a?x=1', 'a'],
    // Escapes of unreserved characters and tab or line breaks are normalized first, as a browser does.
    ['https://utfs.io/f/%30123456789abcdef.webp', '0123456789abcdef.webp'],
    ['https://utfs.io/f/0123456789abc\tdef.webp', '0123456789abcdef.webp'],
  ])('reads the key of the supported spelling %s', (url, key) => {
    expect(canonicalStoredImageKey(url)).toBe(key);
  });

  it.each([
    'https://utfs.io/f/.hidden',
    'https://utfs.io/f/abc%3Fx',
    'https://utfs.io/f/abc%23x',
    'https://utfs.io/f/abc%2Fdef',
    'https://utfs.io/f/abc%3Fx?y',
    'https://utfs.io/f%2Fabc',
    'https://utfs%3A443/f/abc',
    'https%3A//utfs.io/f/abc',
    'HTTPS://utfs.io/f/abc',
    'https://utfs.io/f/abc/def',
    'https://utfs.io/f/abc/',
    'https://utfs.io/x/f/abc',
    'https://user@utfs.io/f/abc',
    'https://user:pw@utfs.io/f/abc',
    'https://utfs.io:8443/f/abc',
    'https://utfs.io:/f/abc',
    'https://utfs.io./f/abc',
    'https://utfs.io.example.com/f/abc',
    'https://evil.example/f/abc',
    'https://evil.example/proxy?file=https://utfs.io/f/0123456789abcdef.webp',
    '',
  ])('treats %j as opaque', (url) => {
    expect(canonicalStoredImageKey(url)).toBeNull();
  });
});
