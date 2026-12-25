import { safeCallbackUrl } from './safe-callback-url';

// The address a person returns to after registration or sign-in. It passes through pages, request
// bodies, cookies and a letter, so every step reads it with `returnPath` again: an address that is
// not on this site or is too long is no address, and the step uses its own default.
export const RETURN_PATH_PARAM = 'callbackUrl';
export const RETURN_PATH_MAX_LENGTH = 512;

export function returnPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > RETURN_PATH_MAX_LENGTH) return null;
  const path = safeCallbackUrl(value);
  // `safeCallbackUrl` answers a refusal with the home page.
  if (path === '/' && value !== '/') return null;
  return path.length > RETURN_PATH_MAX_LENGTH ? null : path;
}

/** `path` with the return address in its query, if there is one. */
export function withReturnPath(path: string, returnTo: string | null | undefined): string {
  if (!returnTo) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${RETURN_PATH_PARAM}=${encodeURIComponent(returnTo)}`;
}
