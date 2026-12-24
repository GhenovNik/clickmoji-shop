import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
    ];
  },
  images: {
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [480, 560, 640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    qualities: [45, 55, 75],
    minimumCacheTTL: 2592000, // 30 days
    // The optimizer keeps its results in a cache that everybody shares. Of this site it may read the
    // built assets and the pictures of `public/`, which can be catalogue pictures, but never a route:
    // /api/account/photo/<token> answers its owner alone (AGE-2111). A new picture in `public/` needs a
    // line here; src/test/next-config-images.test.ts compares the two.
    localPatterns: [
      '/_next/static/media/**',
      '/apple-touch-icon.png',
      '/icon.svg',
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      // Letters only, as in the matcher of src/proxy.ts: no encoded slash or dot.
      '/avatars/+([a-z]).webp',
    ].map((pathname) => ({ pathname, search: '' })),
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'utfs.io',
        port: '',
        pathname: '/f/*',
        search: '',
      },
      {
        protocol: 'https',
        hostname: '3kv5vvupx6.ufs.sh',
        port: '',
        pathname: '/f/*',
        search: '',
      },
    ],
  },
};

export default withNextIntl(nextConfig);
