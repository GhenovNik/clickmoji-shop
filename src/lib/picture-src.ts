import { currentPictureUrl } from './http-url';

// Stale snapshots may outlive the host migration. Only a plain legacy URL can be rewritten safely;
// for any other one show the fallback rather than hand a rejected host to next/image. The host is
// read with `URL`, as next/image does: it ignores letter case, outer spaces, tabs and line breaks.
export function pictureSrc(src: string | null | undefined): string | null {
  if (typeof src !== 'string' || !src.trim()) return null;
  const url = currentPictureUrl(src);
  try {
    return new URL(url).hostname === 'utfs.io' ? null : url;
  } catch {
    // A local path.
    return url;
  }
}
