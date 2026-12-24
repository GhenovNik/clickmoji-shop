export const PRODUCTION_ORIGIN = 'https://clickmoji-shop.vercel.app';

// `URL` has already normalized the host: `127.1` is `127.0.0.1` here, and IPv6 is in brackets.
function isLoopbackHost(hostname: string) {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d+){3}$/.test(hostname);
}

/**
 * The public address of the application: an origin, without path, query, fragment or credentials.
 * It is printed as a QR code and copied by people, so a value that is not a complete web address
 * falls back to production instead of reaching them. HTTP is only for this machine.
 *
 * The variable is written out in full because Next.js replaces exactly this text at build time.
 */
export function canonicalOrigin(value: string | undefined = process.env.NEXT_PUBLIC_APP_URL) {
  const text = value?.trim() ?? '';
  // `URL` also repairs `https:host`, backslashes and line breaks; a repaired address is a guess.
  if (!/^https?:\/\/[^\s\\/]+[^\s\\]*$/i.test(text)) return PRODUCTION_ORIGIN;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return PRODUCTION_ORIGIN;
  }
  if (url.protocol === 'https:' || isLoopbackHost(url.hostname)) return url.origin;
  return PRODUCTION_ORIGIN;
}
