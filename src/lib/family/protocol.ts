// What the browser and the server have to agree on. No server code here: screens import it too.

/** Names the membership a page was opened with; a request of a former one is refused. */
export const MEMBERSHIP_HEADER = 'x-family-membership';

export const FAMILY_NAME_MAX_LENGTH = 60;

export const FAMILY_LISTS_PATH = '/lists/family';
export const FAMILY_JOIN_PATH = '/family/join';

/**
 * The token is in the fragment, which a browser never sends: it stays out of the access log, the
 * `Referer` header and the sight of a bot that opens the link for a preview.
 */
export function invitationLink(origin: string, token: string): string {
  return `${origin}${FAMILY_JOIN_PATH}#${token}`;
}

const TOKEN = /^[\w-]{43}$/;

/** The token of an invitation link, or null for any other text. The host is not compared. */
export function invitationToken(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  const token = url.hash.slice(1);
  return url.pathname === FAMILY_JOIN_PATH && TOKEN.test(token) ? token : null;
}
