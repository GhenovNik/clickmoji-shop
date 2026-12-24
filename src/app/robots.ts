import type { MetadataRoute } from 'next';
import { canonicalOrigin } from '@/lib/canonical-origin';

const siteUrl = canonicalOrigin();

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: ['/', '/categories'],
      disallow: ['/admin', '/api', '/lists', '/history', '/categories/favorites'],
    },
    sitemap: `${siteUrl}/sitemap.xml`,
  };
}
