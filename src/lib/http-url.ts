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
 * default, no credentials, no query, and a `/f/<key>` path. A look-alike (`utfs.io.example.com`,
 * `x.utfs.io`, a trailing dot, an IP literal) is refused before any request.
 */
export function isUploadthingPictureUrl(rawUrl: string): boolean {
  const parsed = parseSafeHttpUrl(rawUrl, true);
  if (!parsed) return false;
  if (!UPLOADTHING_PICTURE_HOSTS.includes(parsed.hostname)) return false;
  if (parsed.port !== '' || parsed.search !== '') return false;
  return /^\/f\/[^/]+$/.test(parsed.pathname);
}
