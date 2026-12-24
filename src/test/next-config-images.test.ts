// @vitest-environment node
import { hasLocalMatch } from 'next/dist/shared/lib/match-local-pattern';
import { describe, expect, it } from 'vitest';

import nextConfig from '../../next.config';

describe('next.config images', () => {
  it('sets minimumCacheTTL to 2592000 (30 days)', () => {
    expect(nextConfig.images?.minimumCacheTTL).toBe(2592000);
  });

  it('keeps the base remotePatterns hosts', () => {
    const hostnames = nextConfig.images?.remotePatterns?.map((pattern) => pattern.hostname);
    expect(hostnames).toEqual(['utfs.io', '3kv5vvupx6.ufs.sh']);
  });

  it('lets the optimizer read built assets of this site and no route of it (AGE-2111)', () => {
    const allowed = (path: string) => hasLocalMatch(nextConfig.images?.localPatterns, path);
    expect(allowed('/_next/static/media/apple.0a1b2c.webp')).toBe(true);
    expect(allowed('/api/account/photo/token')).toBe(false);
    expect(allowed('/_next/static/media/../../../api/account/photo/token')).toBe(false);
    expect(allowed('/api/account/photo/token?a=/_next/static/media/a.webp')).toBe(false);
  });
});
