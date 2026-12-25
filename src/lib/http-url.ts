import { canonicalStoredImageKey } from './services/stored-image-references';

/**
 * Parses an HTTP(S) URL without whitespace or embedded credentials; returns null if malformed or
 * disallowed.
 */
export function parseSafeHttpUrl(raw: string, requireHttps = false): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (requireHttps) {
    if (parsed.protocol !== 'https:') return null;
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  return parsed;
}

// The UploadThing hosts that serve catalogue pictures: the legacy `utfs.io` and the app host
// `3kv5vvupx6.ufs.sh`. Verified against the real URL formats: `file.ufsUrl` of the uploader
// (src/app/api/uploadthing/core.ts) and the `/f/<key>` paths of docs/api.md and the delete route.
// The storefront allows the same two hosts (next.config.ts). The residual risk that DNS resolves
// these trusted CDN names to a private address is accepted (AGE-1465 #27): the hosts are the
// project's own UploadThing CDN and the connection is not pinned to an IP.
export const UPLOADTHING_PICTURE_HOSTS: readonly string[] = ['utfs.io', '3kv5vvupx6.ufs.sh'];

/**
 * True only for an https URL on one of the fixed UploadThing hosts, with no port other than the
 * default and a plain `/f/<key>` path. The raw reference and the browser URL must
 * name the same file as cleanup. In particular, never accept a normalized traversal.
 */
export function isUploadthingPictureUrl(rawUrl: string): boolean {
  const parsed = parseSafeHttpUrl(rawUrl, true);
  if (!parsed) return false;
  if (!UPLOADTHING_PICTURE_HOSTS.includes(parsed.hostname)) return false;
  const key = canonicalStoredImageKey(rawUrl);
  return key !== null && parsed.href === `https://${parsed.hostname}/f/${key}`;
}

// Only shipped static images may be opened as local previews.
export const STATIC_CATALOG_PREVIEWS: ReadonlySet<string> = new Set([
  '/apple-touch-icon.png',
  '/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
]);

export function isCatalogPreviewUrl(rawUrl: string): boolean {
  return STATIC_CATALOG_PREVIEWS.has(rawUrl) || isUploadthingPictureUrl(rawUrl);
}
