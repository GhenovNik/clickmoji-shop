import { getAppBaseUrl } from './app-url';
import { RETURN_PATH_PARAM, returnPath } from './return-path';

// The return address of a Google round trip (AGE-2113). NextAuth keeps it as a full URL in its
// callback-url cookie and uses it only after a success; these functions put it back into the page
// that a refused or canceled attempt opens, where the person tries again.

/** The checked path of an address that NextAuth holds: a path, or a full URL of this site. */
export function returnPathOfAuthUrl(request: Request, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let path = value;
  if (!value.startsWith('/')) {
    try {
      const url = new URL(value);
      const own = [new URL(request.url).origin, new URL(getAppBaseUrl()).origin];
      if (!own.includes(url.origin)) return null;
      path = url.pathname + url.search + url.hash;
    } catch {
      return null;
    }
  }
  const checked = returnPath(path);
  // The home page is what the pages open without an address, unless an invitation is open.
  return checked === '/' ? null : checked;
}

const RETRY_PAGES = ['/login', '/register'];
const NEXTAUTH_ERROR_PAGES = ['/api/auth/error', '/api/auth/signin'];

/**
 * A redirect to /login or /register gets the return address, its own or `fallback`; any other
 * response is returned as it is. With `skipErrorPages`, NextAuth's own error pages are left out: they
 * lead to /login too, but with the callback-url cookie of the ordinary instance.
 */
export function redirectWithReturnPath(
  request: Request,
  response: Response,
  fallback: string | null,
  { skipErrorPages = false } = {}
): Response {
  const location = response.headers.get('location');
  if (!location) return response;
  let target: URL;
  try {
    target = new URL(location, request.url);
  } catch {
    return response;
  }
  const error = target.searchParams.get('error');
  if (skipErrorPages && error && NEXTAUTH_ERROR_PAGES.includes(target.pathname)) {
    target.pathname = '/login';
    target.search = new URLSearchParams({ error }).toString();
  }
  if (!RETRY_PAGES.includes(target.pathname)) return response;

  const address =
    returnPathOfAuthUrl(request, target.searchParams.get(RETURN_PATH_PARAM)) ?? fallback;
  target.searchParams.delete(RETURN_PATH_PARAM);
  if (address) target.searchParams.set(RETURN_PATH_PARAM, address);

  const headers = new Headers(response.headers);
  headers.set(
    'location',
    location.startsWith('/') ? target.pathname + target.search : target.toString()
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
