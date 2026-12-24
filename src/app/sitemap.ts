import type { MetadataRoute } from 'next';
import { canonicalOrigin } from '@/lib/canonical-origin';

const siteUrl = canonicalOrigin();

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    {
      url: siteUrl,
      changeFrequency: 'monthly',
      priority: 1,
    },
    {
      url: `${siteUrl}/categories`,
      changeFrequency: 'weekly',
      priority: 0.8,
    },
  ];
}
