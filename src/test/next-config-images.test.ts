// @vitest-environment node
import { existsSync, readdirSync } from 'node:fs';
import { hasLocalMatch } from 'next/dist/shared/lib/match-local-pattern';
import { matchRemotePattern } from 'next/dist/shared/lib/match-remote-pattern';
import { describe, expect, it } from 'vitest';

import { AVATAR_KEYS, avatarPath } from '@/lib/avatars';
import { STATIC_CATALOG_PREVIEWS } from '@/lib/http-url';
import nextConfig from '../../next.config';

describe('next.config images', () => {
  it('sets minimumCacheTTL to 2592000 (30 days)', () => {
    expect(nextConfig.images?.minimumCacheTTL).toBe(2592000);
  });

  it('optimizes pictures on the app host but not on the legacy host (AGE-997)', () => {
    const patterns = nextConfig.images?.remotePatterns ?? [];
    const allowed = (src: string) => patterns.some((p) => matchRemotePattern(p, new URL(src)));
    expect(allowed('https://3kv5vvupx6.ufs.sh/f/apple.webp')).toBe(true);
    expect(allowed('https://utfs.io/f/apple.webp')).toBe(false);
  });

  describe('what the optimizer may read of this site (AGE-2111)', () => {
    const allowed = (path: string) => hasLocalMatch(nextConfig.images?.localPatterns, path);
    const files = (directory: string) =>
      readdirSync(directory, { recursive: true, encoding: 'utf8' }).map((file) => `/${file}`);
    const pictures = files('public').filter((file) =>
      /\.(avif|gif|ico|jpe?g|png|svg|webp)$/i.test(file)
    );
    const routes = files('src/app')
      .filter((file) => /\/route\.tsx?$/.test(file))
      .map((file) =>
        file
          .replace(/\/route\.tsx?$/, '')
          .replace(/\/\([^/]+\)/g, '')
          .replace(/\[[^/]+\]/g, 'token')
      );

    it.each([...STATIC_CATALOG_PREVIEWS, ...AVATAR_KEYS.map(avatarPath), ...pictures])(
      'the shipped picture %s, without a query',
      (path) => {
        expect(existsSync(`public${path}`)).toBe(true);
        expect(allowed(path)).toBe(true);
        expect(allowed(`${path}?a=1`)).toBe(false);
      }
    );

    it('a built asset', () => {
      expect(allowed('/_next/static/media/apple.0a1b2c.webp')).toBe(true);
    });

    it('no route', () => {
      expect(routes).toContain('/api/account/photo/token');
      expect(routes).toContain('/api/personal-emoji/token');
      expect(routes.length).toBeGreaterThan(40);
      expect(routes.filter(allowed)).toEqual([]);
      expect(routes.map((route) => `${route}.webp`).filter(allowed)).toEqual([]);
    });

    it.each([
      '/_next/static/media/../../../api/account/photo/token',
      '/_next/static/media/%2e%2e/%2e%2e/%2E%2E/api/account/photo/token',
      '/_next/static/media/..\\..\\..\\api\\account\\photo\\token',
      '/icons/icon-192.png/../../api/account/photo/token',
      '/icons/icon-192.png/api/account/photo/token',
      '/avatars/../api/account/photo/token.webp',
      '/avatars/..%2Fapi%2Faccount%2Fphoto%2Ftoken.webp',
      '/avatars/%2e%2e%2fapi%2faccount%2fphoto%2ftoken.webp',
      '/avatars/apple.webp/api/account/photo/token.webp',
      '/%61pi/account/photo/token',
      '//api/account/photo/token',
      '/api/account/photo/token?a=/_next/static/media/a.webp',
      '/api/account/photo/token#/icon.svg',
      '/manifest.json',
      '/',
    ])('not %s', (path) => {
      expect(allowed(path)).toBe(false);
    });
  });
});
