import { currentPictureUrl, parseSafeHttpUrl } from './http-url';

// Stale snapshots may outlive the host migration. A signed or escaped legacy URL cannot be
// rewritten safely; show the fallback rather than hand a rejected host to next/image.
export function pictureSrc(src: string | null | undefined): string | null {
  if (typeof src !== 'string' || !src.trim()) return null;
  const url = currentPictureUrl(src);
  return /^https?:/i.test(url) && parseSafeHttpUrl(url)?.hostname === 'utfs.io' ? null : url;
}
