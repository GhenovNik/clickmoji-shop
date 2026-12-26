import { createHash } from 'node:crypto';
import { getToken } from 'next-auth/jwt';
import type { NextRequest } from 'next/server';
import { isValidEmail, normalizeEmail } from './auth-security';
import { isGuestEmail, isSessionTokenFreshForUser } from './guest';
import { hiddenFailure, hideFailure } from './log-failure';
import { prisma } from './prisma';

const LINK_PURPOSE = 'google-account-link';
const LINK_TTL_MS = 5 * 60 * 1000;

export function verifiedGoogleIdentity(
  subject: unknown,
  profile?: { email?: string | null; email_verified?: unknown }
) {
  if (
    typeof subject !== 'string' ||
    !subject.trim() ||
    profile?.email_verified !== true ||
    typeof profile.email !== 'string'
  ) {
    return null;
  }
  const email = normalizeEmail(profile.email);
  return isValidEmail(email) && !isGuestEmail(email) ? { subject, email } : null;
}

export function isUniqueConstraintViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

export async function findGoogleEmailAccount(email: string) {
  const [user] = await prisma.$queryRaw<Array<{ isGuest: boolean }>>`
    SELECT "isGuest" FROM users WHERE lower(email) = ${email}
    ORDER BY "isGuest" ASC LIMIT 1
  `;
  return user;
}

export type GoogleLinkSession = { userId: string; sessionId: string; createdAt: Date };

export async function readGoogleLinkSession(
  request: NextRequest,
  secure: boolean
): Promise<GoogleLinkSession | null> {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret || request.headers.has('authorization')) return null;
  const token = await getToken({ req: request, secret, secureCookie: secure });
  if (
    !token?.id ||
    typeof token.id !== 'string' ||
    token.sub !== token.id ||
    token.isGuest !== false ||
    typeof token.sessionId !== 'string' ||
    !token.sessionId
  ) {
    return null;
  }
  const user = await prisma.user.findUnique({
    where: { id: token.id },
    select: { isGuest: true, createdAt: true, email: true },
  });
  if (
    !user ||
    user.isGuest ||
    isGuestEmail(user.email) ||
    !isSessionTokenFreshForUser(token.sessionIssuedAt, user.createdAt)
  ) {
    return null;
  }
  return { userId: token.id, sessionId: token.sessionId, createdAt: user.createdAt };
}

function linkRequestFilter(session: GoogleLinkSession, state: string) {
  const token = createHash('sha256')
    .update(
      JSON.stringify([LINK_PURPOSE, session.userId, session.createdAt, session.sessionId, state])
    )
    .digest('hex');
  return { email: LINK_PURPOSE, token };
}

// The existing expiring-token table provides a durable, atomically consumable record. The
// reserved non-email namespace and purpose-bound digest are disjoint from email verification.
export async function storeGoogleLinkRequest(session: GoogleLinkSession, state: string) {
  const now = new Date();
  await prisma.emailVerificationToken.deleteMany({
    where: { email: LINK_PURPOSE, expiresAt: { lte: now } },
  });
  await prisma.emailVerificationToken.create({
    data: {
      ...linkRequestFilter(session, state),
      expiresAt: new Date(now.getTime() + LINK_TTL_MS),
    },
  });
}

export async function consumeGoogleLinkRequest(session: GoogleLinkSession, state: string) {
  const result = await prisma.emailVerificationToken.deleteMany({
    where: { ...linkRequestFilter(session, state), expiresAt: { gt: new Date() } },
  });
  return result.count === 1;
}

export async function linkGoogleAccount(
  session: GoogleLinkSession,
  subject: unknown,
  profile?: { email?: string | null; email_verified?: unknown }
) {
  const identity = verifiedGoogleIdentity(subject, profile);
  if (!identity) return 'unverified';

  const user = await hideFailure('The account was not read', () =>
    prisma.user.findUnique({ where: { id: session.userId }, select: { email: true } })
  );
  if (!user || normalizeEmail(user.email) !== identity.email) return 'email-mismatch';

  try {
    const result = await prisma.user.updateMany({
      where: {
        id: session.userId,
        createdAt: session.createdAt,
        isGuest: false,
        email: user.email,
        googleSubject: null,
      },
      data: { googleSubject: identity.subject },
    });
    return result.count === 1 ? 'linked' : 'conflict';
  } catch (error) {
    if (isUniqueConstraintViolation(error)) return 'conflict';
    // next-auth puts the message of what is thrown here into the address of its error page.
    throw hiddenFailure('The Google account was not linked', error);
  }
}
