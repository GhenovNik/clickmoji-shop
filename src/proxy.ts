import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { LOCALE_COOKIE } from '@/i18n/config';
import { adminOwnerRefusal } from '@/lib/admin-owner';
import { isAdminPath } from '@/lib/admin-path';
import { FAMILY_JOIN_PATH } from '@/lib/family/protocol';
import { familyListsEnabled } from '@/lib/family/switch';
import { isSessionTokenValidForRow } from '@/lib/guest';
import { hideFailure } from '@/lib/log-failure';
import { prisma } from '@/lib/prisma';
import {
  checkRateLimit,
  getClientIp,
  getRequestLocale,
  rateLimitResponse,
} from '@/lib/auth-security';
import {
  FUNNEL_GUEST_COOKIE,
  FUNNEL_GUEST_MAX_AGE_SECONDS,
  mintGuestCredential,
  recordFunnelEvent,
  verifyGuestToken,
} from '@/lib/funnel';

const publicRoutes = [
  '/',
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/terms',
  '/privacy',
  '/manifest.json',
  '/sw.js',
  '/offline.html',
  '/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/apple-touch-icon.png',
  '/robots.txt',
  '/sitemap.xml',
];

const isPublicCatalogRoute = (pathname: string) => {
  if (pathname === '/categories') {
    return true;
  }

  return /^\/categories\/[^/]+\/products$/.test(pathname);
};

const isPrefetchRequest = (request: NextRequest) =>
  request.headers.get('next-router-prefetch') === '1' ||
  request.headers.get('purpose') === 'prefetch' ||
  Boolean(request.headers.get('sec-purpose')?.toLowerCase().includes('prefetch'));

/** Public pages a visitor can enter directly, without going through the homepage. */
const isFunnelEntryRoute = (pathname: string) =>
  pathname === '/' ||
  pathname === '/login' ||
  pathname === '/register' ||
  isPublicCatalogRoute(pathname);

/** A full document load: not a prefetch and not a client-side RSC navigation. */
const isDocumentGetRequest = (request: NextRequest) =>
  request.method === 'GET' && !isPrefetchRequest(request) && request.headers.get('rsc') !== '1';

const hasPlaywrightAuthBypass = (request: NextRequest) => {
  const bypassToken = process.env.PLAYWRIGHT_AUTH_BYPASS_TOKEN;

  return (
    process.env.PLAYWRIGHT_AUTH_BYPASS === '1' &&
    Boolean(bypassToken) &&
    request.cookies.get('clickmoji-e2e-auth')?.value === bypassToken
  );
};

export default async function proxy(request: NextRequest) {
  const { nextUrl } = request;
  const pathname = nextUrl.pathname;

  if (pathname.endsWith('/api/auth/callback/credentials')) {
    const limit = await checkRateLimit({
      key: `auth:login:ip:${getClientIp(request)}`,
      limit: 20,
      windowMs: 10 * 60 * 1000,
    });

    if (!limit.allowed) {
      return rateLimitResponse(limit.resetAt, getRequestLocale(request));
    }
  }

  if (pathname.startsWith('/api')) {
    return NextResponse.next();
  }

  const token = await getToken({
    req: request,
    secret: process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET,
  });

  // The account row is the canonical source: the id bound into the token must still name a live
  // account, and the token's immutable issuance claim must not predate that row. A deleted or
  // recreated account, or a token without a complete claim set, is treated as signed out.
  const hasCompleteIdentity =
    typeof token?.id === 'string' && token.id.length > 0 && token.sub === token.id;
  const account =
    token && hasCompleteIdentity
      ? await hideFailure('The account was not read', () =>
          prisma.user.findUnique({
            where: { id: token.id as string },
            select: { id: true, createdAt: true, role: true, isGuest: true },
          })
        )
      : null;
  // Same predicate as the jwt callback (guest.ts): a guest token whose row is now an account is
  // signed out here too, so the route guard and the session agree on who is logged in.
  const activeAccount =
    token && account && isSessionTokenValidForRow(token, account) ? account : null;
  const hasE2EAuth = hasPlaywrightAuthBypass(request);
  const isLoggedIn = Boolean(activeAccount) || hasE2EAuth;
  // Guest status comes from the DB label of the active account, never from the token alone.
  const isGuest = !hasE2EAuth && Boolean(activeAccount?.isGuest);
  const userRole = hasE2EAuth ? 'USER' : activeAccount?.role;
  const isPublicRoute =
    publicRoutes.includes(pathname) ||
    isPublicCatalogRoute(pathname) ||
    // The page keeps the invitation in the tab and then offers the sign-in itself: the token is in
    // the fragment, so a redirect from here could not carry it (AGE-2097, FR-4).
    (pathname === FAMILY_JOIN_PATH && familyListsEnabled());

  if (isAdminPath(pathname)) {
    if (!isLoggedIn) {
      const loginUrl = new URL('/login', request.url);
      return NextResponse.redirect(loginUrl);
    }

    if (isGuest || userRole !== 'ADMIN') {
      return NextResponse.redirect(new URL('/', request.url));
    }

    // AGE-2094: only the ADMIN_OWNER_ID account enters the subtree. Another administrator may
    // open /admin alone, where the server layout re-checks and renders only the refusal reason.
    if (adminOwnerRefusal(activeAccount?.id ?? '') && pathname !== '/admin') {
      return NextResponse.redirect(new URL('/admin', request.url));
    }

    // Only the forwarded request uses Russian. The shopper's saved language cookie is not
    // written, and a client cookie never decides this: the proxy sets it after the checks above.
    request.cookies.set(LOCALE_COOKIE, 'ru');
    return NextResponse.next({ request: { headers: request.headers } });
  }

  if (!isLoggedIn && !isPublicRoute) {
    return NextResponse.redirect(new URL('/login', request.url));
  }

  // Guests can still visit /login and /register to sign into or create a regular account.
  if (isLoggedIn && !isGuest && (pathname === '/login' || pathname === '/register')) {
    return NextResponse.redirect(new URL('/', request.url));
  }

  if (isFunnelEntryRoute(pathname) && isDocumentGetRequest(request)) {
    return recordEntryVisit(request, activeAccount ? (token?.id as string) : null);
  }

  return NextResponse.next();
}

/**
 * Records a VISIT for a direct document entry (homepage, login, register or public catalog).
 * Only a server-signed guest cookie is trusted; an absent or forged cookie is replaced with a new
 * minted one. Recording is best-effort and never blocks the page response.
 */
async function recordEntryVisit(request: NextRequest, userId: string | null) {
  const verifiedGuestId = verifyGuestToken(request.cookies.get(FUNNEL_GUEST_COOKIE)?.value);
  const minted = verifiedGuestId ? null : mintGuestCredential();
  const guestId = verifiedGuestId ?? minted?.guestId ?? null;

  await recordFunnelEvent({ type: 'VISIT', guestId, userId });

  const response = NextResponse.next();
  if (minted) {
    response.cookies.set(FUNNEL_GUEST_COOKIE, minted.cookieValue, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: FUNNEL_GUEST_MAX_AGE_SECONDS,
    });
  }
  return response;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|ocr-v7/|avatars/[a-z]+\\.webp$|favicon.ico|icon.svg|manifest.json|sw.js|offline.html|robots.txt|sitemap.xml|icons/icon-192\\.png$|icons/icon-512\\.png$|apple-touch-icon\\.png$).*)',
  ],
};
