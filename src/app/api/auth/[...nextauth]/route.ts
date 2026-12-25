import NextAuth, { type NextAuthOptions } from 'next-auth';
import { decode } from 'next-auth/jwt';
import type { NextRequest } from 'next/server';
import { getAppBaseUrl } from '@/lib/app-url';
import { redirectWithReturnPath, returnPathOfAuthUrl } from '@/lib/auth-return-path';
import {
  authOptions,
  googleLinkAuthOptions,
  googleLinkOAuthCookies,
  guestUpgradeAuthOptions,
} from '@/lib/auth';
import {
  consumeGoogleLinkRequest,
  readGoogleLinkSession,
  storeGoogleLinkRequest,
} from '@/lib/google-account';
import { GOOGLE_LINK_START_FIELD, GOOGLE_LINK_START_VALUE } from '@/lib/google-link-intent';
import { shouldUseSecureSessionCookies } from '@/lib/guest';
import {
  mintGuestUpgradeArm,
  mintGuestUpgradeIntent,
  readGuestUpgradeArm,
  readGuestUpgradeIntent,
  resolveRegistrationGuest,
} from '@/lib/guest-promotion';
import {
  GOOGLE_PROVIDER_ID,
  GUEST_UPGRADE_ARM_COOKIE,
  GUEST_UPGRADE_INTENT_COOKIE,
  GUEST_UPGRADE_INTENT_MAX_AGE_SECONDS,
  GUEST_UPGRADE_START_FIELD,
  GUEST_UPGRADE_START_VALUE,
} from '@/lib/guest-upgrade-intent';
import {
  expiredCookieHeader,
  guestUpgradeOAuthCookieNames,
  guestUpgradeOAuthCookies,
  guestUpgradeStateCookieName,
  intentCookieHeader,
  oauthRoundTripCookieNames,
} from '@/lib/guest-upgrade-oauth';
import { withReturnPath } from '@/lib/return-path';

/**
 * NextAuth routes (AGE-1667). The explicit guest upgrade uses the same Google provider and redirect
 * URI as ordinary sign-in, so the server tells the two apart by what each request carries:
 *
 *   - Start (POST /api/auth/signin/google). Explicit only when the form body names the start (the
 *     GUEST_UPGRADE_START_FIELD option that the register page passes to signIn). The explicit start
 *     requires the server-side arm cookie (set by POST /api/auth/guest-upgrade for a live guest) and
 *     consumes it. It runs the upgrade NextAuth instance and binds an intent cookie to the guest's
 *     User.id and to the OAuth `state` in the authorization URL. Any refusal is returned as JSON,
 *     never as an ordinary start. Every other POST is ordinary: it runs the ordinary instance and
 *     does not read, consume or update the arm.
 *   - Callback (GET /api/auth/callback/google). The request's `state` decides the mode. It is explicit
 *     when it equals the intent's state, or the state of the upgrade instance's own round-trip cookie.
 *     An explicit callback whose intent is missing or names another attempt is refused, and nothing
 *     falls through to ordinary sign-up. Any other callback is ordinary, so an ordinary sign-in is
 *     never refused because an upgrade started (or the reverse).
 *
 * Single use: the promotion itself is one conditional update (see guest-promotion.ts). The round-trip,
 * arm and intent cookies are cleared on every explicit exit: success, refusal and cancellation.
 */

const ordinaryHandler = NextAuth(authOptions);

type RouteContext = { params: Promise<{ nextauth?: string[] }> };

type UpgradeHandler = (request: NextRequest, context: RouteContext) => Promise<Response>;

const REGISTER_EXPIRED_PATH = '/register?upgrade=expired';

/** A callback refusal: a redirect, as NextAuth's own callback refusals are. */
function expiredRedirect(request: NextRequest, secure: boolean): Response {
  const path = withReturnPath(REGISTER_EXPIRED_PATH, upgradeReturnPath(request, secure));
  return Response.redirect(new URL(path, request.url), 302);
}

/** Where the person started this upgrade: the callback-url cookie of its own NextAuth instance. */
function upgradeReturnPath(request: NextRequest, secure: boolean): string | null {
  const { name } = guestUpgradeOAuthCookies(secure).callbackUrl;
  return returnPathOfAuthUrl(request, request.cookies.get(name)?.value);
}

/**
 * A start refusal. The NextAuth client reads `url` from the JSON and navigates there; a redirect
 * would be followed by fetch and break its JSON read.
 */
function expiredStartJson(request: Request, callbackUrl: string | null): Response {
  const path = withReturnPath(REGISTER_EXPIRED_PATH, returnPathOfAuthUrl(request, callbackUrl));
  return Response.json({ url: new URL(path, request.url).toString() });
}

function withCookies(response: Response, cookies: string[]): Response {
  const headers = new Headers(response.headers);
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The `state` that NextAuth put into the authorization URL of this start, or null. */
async function authorizationState(response: Response): Promise<string | null> {
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { url?: unknown } | null;
  try {
    return typeof body?.url === 'string' ? new URL(body.url).searchParams.get('state') : null;
  } catch {
    return null;
  }
}

/**
 * The OAuth state held by an explicit flow’s round-trip cookie, read from the request. It
 * is a NextAuth JWE of `{ value: state, provider }` salted with the cookie name. Null when absent,
 * malformed or not verifiable with this secret.
 */
async function roundTripState(request: NextRequest, name: string): Promise<string | null> {
  const token = request.cookies.get(name)?.value;
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!token || !secret) return null;
  try {
    const claims = (await decode({ token, secret, salt: name })) as { value?: unknown } | null;
    return typeof claims?.value === 'string' ? claims.value : null;
  } catch {
    return null;
  }
}

/**
 * Explicit start. The arm must be fresh, and the caller must still be the live guest it names. Any
 * refusal returns `expired` JSON with the arm cleared, and never an ordinary start.
 */
async function startGoogleUpgrade(
  request: NextRequest,
  context: RouteContext,
  secure: boolean,
  callbackUrl: string | null
): Promise<Response> {
  const clearArm = expiredCookieHeader(GUEST_UPGRADE_ARM_COOKIE, secure);
  const arm = await readGuestUpgradeArm(request.cookies.get(GUEST_UPGRADE_ARM_COOKIE)?.value);
  const guest = await resolveRegistrationGuest(request);
  const options: NextAuthOptions | null = guestUpgradeAuthOptions(secure);
  if (!arm || !options || guest.kind !== 'guest' || guest.userId !== arm.guestUserId) {
    return withCookies(expiredStartJson(request, callbackUrl), [clearArm]);
  }

  const upgrade = NextAuth(options) as UpgradeHandler;
  const response = await upgrade(request, context);
  if (!response.ok) return withCookies(response, [clearArm]);

  const state = await authorizationState(response);
  // No state in the authorization URL: no intent is set, so the start fails closed.
  if (!state) return withCookies(expiredStartJson(request, callbackUrl), [clearArm]);

  let value: string;
  try {
    value = await mintGuestUpgradeIntent(guest.userId, state);
  } catch {
    return Response.json({ error: 'guestUpgradeUnavailable' }, { status: 500 });
  }
  return withCookies(response, [
    intentCookieHeader(value, GUEST_UPGRADE_INTENT_MAX_AGE_SECONDS, secure),
    clearArm,
  ]);
}

/**
 * Callback of an explicit round trip. The intent must name this round trip's state. A callback whose
 * intent is missing or names another attempt is refused. Cookies are cleared only when that refusal
 * belongs to this attempt (no intent left); a newer attempt's intent is never touched.
 */
async function finishGoogleUpgrade(
  request: NextRequest,
  context: RouteContext,
  upgrade: UpgradeHandler,
  secure: boolean,
  intentState: string | null
): Promise<Response> {
  const state = new URL(request.url).searchParams.get('state');
  if (!intentState || intentState !== state) {
    const belongsToThisAttempt = intentState === null;
    const cleared = belongsToThisAttempt
      ? guestUpgradeOAuthCookieNames(secure).map((name) => expiredCookieHeader(name, secure))
      : [];
    return withCookies(expiredRedirect(request, secure), cleared);
  }

  const response = redirectWithReturnPath(
    request,
    await upgrade(request, context),
    upgradeReturnPath(request, secure),
    { skipErrorPages: true }
  );
  const cleared = [...guestUpgradeOAuthCookieNames(secure), GUEST_UPGRADE_INTENT_COOKIE].map(
    (name) => expiredCookieHeader(name, secure)
  );
  return withCookies(response, cleared);
}

const LINK_EXPIRED_PATH = '/account?google=expired';
const LINK_FAILED_PATH = '/account?google=failed';

async function startGoogleLink(request: NextRequest, context: RouteContext, secure: boolean) {
  const respond = (path: string) =>
    Response.json({ url: new URL(path, getAppBaseUrl()).toString() });
  try {
    const options = googleLinkAuthOptions(secure);
    const session = options && (await readGoogleLinkSession(request, secure));
    if (!options || !session) return respond(LINK_EXPIRED_PATH);

    // NextAuth validates CSRF before emitting the authorization URL and its state.
    const response = await NextAuth(options)(request, context);
    const state = response.ok ? await authorizationState(response) : null;
    if (!state) return respond(LINK_FAILED_PATH);
    await storeGoogleLinkRequest(session, state);
    return response;
  } catch {
    return respond(LINK_FAILED_PATH);
  }
}

async function finishGoogleLink(
  request: NextRequest,
  context: RouteContext,
  secure: boolean,
  state: string
) {
  const clear = oauthRoundTripCookieNames(googleLinkOAuthCookies(secure)).map((name) =>
    expiredCookieHeader(name, secure)
  );
  const respond = (path: string) =>
    withCookies(Response.redirect(new URL(path, getAppBaseUrl()), 302), clear);
  try {
    const session = await readGoogleLinkSession(request, secure);
    const options = session && googleLinkAuthOptions(secure, session);
    // Consume before the OAuth exchange so cancellation, provider failure and concurrent
    // callbacks cannot reuse this request.
    if (!session || !options || !(await consumeGoogleLinkRequest(session, state))) {
      return respond(LINK_EXPIRED_PATH);
    }
    const response = await NextAuth(options)(request, context);
    const location = response.headers.get('location');
    return respond(location?.startsWith('/account?google=') ? location : LINK_FAILED_PATH);
  } catch {
    return respond(LINK_FAILED_PATH);
  }
}

async function dispatch(request: NextRequest, context: RouteContext): Promise<Response> {
  const segments = (await context.params).nextauth ?? [];
  const isGoogle = segments[1] === GOOGLE_PROVIDER_ID;
  const secure = shouldUseSecureSessionCookies(request);

  if (isGoogle && segments[0] === 'signin' && request.method === 'POST') {
    const fields = new URLSearchParams(
      await request
        .clone()
        .text()
        .catch(() => '')
    );
    if (fields.get(GOOGLE_LINK_START_FIELD) === GOOGLE_LINK_START_VALUE) {
      return startGoogleLink(request, context, secure);
    }
    if (fields.get(GUEST_UPGRADE_START_FIELD) === GUEST_UPGRADE_START_VALUE) {
      return startGoogleUpgrade(request, context, secure, fields.get('callbackUrl'));
    }
    return ordinaryHandler(request, context);
  }

  if (isGoogle && segments[0] === 'callback' && request.method === 'GET') {
    const requestState = new URL(request.url).searchParams.get('state');
    const linkState =
      requestState && (await roundTripState(request, googleLinkOAuthCookies(secure).state.name));
    if (linkState && linkState === requestState) {
      return finishGoogleLink(request, context, secure, linkState);
    }
    const intent = await readGuestUpgradeIntent();
    const upgradeState = await roundTripState(request, guestUpgradeStateCookieName(secure));
    const explicit =
      Boolean(requestState) && (intent?.state === requestState || upgradeState === requestState);
    if (!explicit) return ordinarySignInResponse(request, context, secure);

    // Never the ordinary instance: without the upgrade instance, the explicit round trip is refused.
    const options = guestUpgradeAuthOptions(secure);
    if (!options) return expiredRedirect(request, secure);
    const upgrade = NextAuth(options) as UpgradeHandler;
    return finishGoogleUpgrade(request, context, upgrade, secure, intent?.state ?? null);
  }

  if (request.method === 'GET') return ordinarySignInResponse(request, context, secure);
  return ordinaryHandler(request, context);
}

/** The ordinary instance; a refused sign-in opens /login with the address it started from. */
async function ordinarySignInResponse(
  request: NextRequest,
  context: RouteContext,
  secure: boolean
) {
  const cookie = request.cookies.get(`${secure ? '__Secure-' : ''}next-auth.callback-url`)?.value;
  return redirectWithReturnPath(
    request,
    await ordinaryHandler(request, context),
    returnPathOfAuthUrl(request, cookie)
  );
}

export async function GET(request: NextRequest, context: RouteContext) {
  return dispatch(request, context);
}

export async function POST(request: NextRequest, context: RouteContext) {
  return dispatch(request, context);
}
