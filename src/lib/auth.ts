import { randomUUID } from 'node:crypto';
import { getServerSession, type NextAuthOptions } from 'next-auth';
import type { User } from '@prisma/client';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
import bcrypt from 'bcryptjs';
import { imageWithoutPhoto, pictureForNewUser } from './avatars';
import { prisma } from './prisma';
import { authConfig } from './auth.config';
import { isEmailVerificationRequired } from './email';
import { normalizeEmail } from './auth-security';
import { readGuestIdFromRequestScope, recordFunnelEvent } from './funnel';
import {
  readGuestUpgradeIntent,
  resolveGuestFromCookieStore,
  upgradeGuestWithGoogle,
} from './guest-promotion';
import {
  currentSessionIssuedAtSeconds,
  isGuestEmail,
  isGuestTokenSupersededByRow,
  isSessionIssuedAtClaim,
  isSessionTokenFreshForUser,
} from './guest';
import { hiddenFailure, hideFailure, safeErrorCode, safeErrorName } from './log-failure';
import { GOOGLE_PROVIDER_ID } from './guest-upgrade-intent';
import { googleOAuthCookies, guestUpgradeOAuthCookies } from './guest-upgrade-oauth';
import {
  findGoogleEmailAccount,
  isUniqueConstraintViolation,
  linkGoogleAccount,
  verifiedGoogleIdentity,
  type GoogleLinkSession,
} from './google-account';

const providers: NextAuthOptions['providers'] = [
  Credentials({
    name: 'credentials',
    credentials: {
      email: { label: 'Email', type: 'email' },
      password: { label: 'Password', type: 'password' },
    },
    async authorize(credentials) {
      if (!credentials?.email || !credentials?.password) {
        return null;
      }

      const email = normalizeEmail(credentials.email as string);
      const password = credentials.password as string;

      if (isGuestEmail(email)) {
        return null;
      }

      const users = await hideFailure(
        'Sign-in failed',
        () => prisma.$queryRaw<
          Pick<
            User,
            'id' | 'email' | 'name' | 'image' | 'role' | 'isGuest' | 'password' | 'emailVerified'
          >[]
        >`
          SELECT id, email, name, image, role, "isGuest", password, "emailVerified"
          FROM users WHERE lower(email) = ${email} LIMIT 2
        `
      );
      const [user] = users;
      if (users.length !== 1 || user.isGuest || !user.password) {
        return null;
      }

      const isPasswordValid = await bcrypt.compare(password, user.password);

      if (!isPasswordValid) {
        return null;
      }

      if (isEmailVerificationRequired() && !user.emailVerified) {
        throw new Error('EmailNotVerified');
      }

      return {
        id: user.id,
        email: user.email,
        name: user.name,
        // It is kept in the session token and given out by /api/auth/session.
        image: imageWithoutPhoto(user.image),
        role: user.role,
        isGuest: user.isGuest,
      };
    },
  }),
];

const googleConfigured = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

/**
 * The one Google provider (`google`, redirect URI /api/auth/callback/google). The explicit upgrade
 * (AGE-1667) uses a second NextAuth instance built from this same provider, see guestUpgradeAuthOptions.
 * Nothing new is registered with Google.
 */
function googleProvider() {
  return Google({
    clientId: process.env.GOOGLE_CLIENT_ID as string,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
  });
}

if (googleConfigured) {
  providers.push(googleProvider());
}

/** Google identity from the ordinary provider: a verified identity, the same checks either way. */
function isGoogleAccount(account: { provider?: string } | null | undefined): boolean {
  return account?.provider === GOOGLE_PROVIDER_ID;
}

/**
 * Explicit guest upgrade through Google (AGE-1667). Runs only in the upgrade NextAuth instance
 * (guestUpgradeAuthOptions), whose state and PKCE cookies NextAuth has already verified for that
 * round trip. It never falls back to ordinary sign-in: every refusal redirects to the register page
 * with no session and no second user. Promotion keeps the guest's User.id.
 *
 * The guest must be the live guest the upgrade was armed for (the signed intent cookie names it),
 * and the promotion itself is one conditional update `where { id, isGuest: true }`, so a replay of
 * the same upgrade finds the guest already an account and is refused.
 */
async function completeGoogleUpgrade(
  user: {
    id?: string;
    email?: string | null;
    name?: string | null;
    image?: string | null;
    role?: string;
  },
  subject: string,
  profile: { email?: string | null; email_verified?: unknown } | undefined
): Promise<true | string> {
  const intent = await readGuestUpgradeIntent();
  const guest = await resolveGuestFromCookieStore();
  if (!intent || guest.kind !== 'guest' || guest.userId !== intent.guestUserId) {
    return '/register?upgrade=expired';
  }

  const identity = verifiedGoogleIdentity(subject, profile);
  if (!identity) {
    return '/register?upgrade=unverified';
  }

  if (
    await prisma.user.findUnique({
      where: { googleSubject: identity.subject },
      select: { id: true },
    })
  ) {
    return '/register?upgrade=email-taken';
  }
  if (await findGoogleEmailAccount(identity.email)) {
    return '/register?upgrade=email-taken';
  }
  const outcome = await upgradeGuestWithGoogle({
    guest,
    email: identity.email,
    googleSubject: identity.subject,
    emailVerified: true,
    name: user.name || null,
    image: user.image || null,
  });
  if (outcome.status !== 'promoted') {
    return `/register?upgrade=${outcome.status}`;
  }

  user.id = outcome.user.id;
  (user as typeof user & { role?: string; isGuest?: boolean }).role = outcome.user.role;
  (user as typeof user & { isGuest?: boolean }).isGuest = false;
  return true;
}

/**
 * The NextAuth instance that serves the explicit guest upgrade only (AGE-1667): the same `google`
 * provider and redirect URI, the namespaced round-trip cookies of guest-upgrade-oauth.ts, and a
 * sign-in callback that only promotes. Null when Google is not configured. The route picks this
 * instance for a round trip that the server armed and bound to an intent (see the NextAuth route).
 */
export function guestUpgradeAuthOptions(secure: boolean): NextAuthOptions | null {
  if (!googleConfigured) return null;
  return {
    ...authOptions,
    providers: [googleProvider()],
    useSecureCookies: secure,
    cookies: guestUpgradeOAuthCookies(secure),
    callbacks: {
      ...authOptions.callbacks,
      async signIn({ user, account, profile }) {
        if (account?.provider !== GOOGLE_PROVIDER_ID) return false;
        return hideFailure('The upgrade of a guest failed', () =>
          completeGoogleUpgrade(user, account.providerAccountId, profile)
        );
      },
    },
  };
}

export function googleLinkOAuthCookies(secure: boolean) {
  return googleOAuthCookies(secure, 'next-auth.google-link');
}

export function googleLinkAuthOptions(
  secure: boolean,
  session?: GoogleLinkSession
): NextAuthOptions | null {
  if (!googleConfigured) return null;
  return {
    ...authOptions,
    providers: [googleProvider()],
    useSecureCookies: secure,
    cookies: googleLinkOAuthCookies(secure),
    callbacks: {
      ...authOptions.callbacks,
      async signIn({ account, profile }) {
        if (!session || account?.provider !== GOOGLE_PROVIDER_ID) return '/account?google=expired';
        const outcome = await linkGoogleAccount(session, account.providerAccountId, profile);
        // Returning a URL ends the NextAuth callback before it can issue a replacement session.
        return `/account?google=${outcome}`;
      },
    },
  };
}

/**
 * The logger of NextAuth prints the text and the stack of what a callback or the provider throws. This
 * one keeps its code, the class and the code of the error. `metadata` is the error itself or holds it,
 * and a browser can send any object and any code to /api/auth/_log.
 */
const logger: NextAuthOptions['logger'] = {
  error(code, metadata) {
    const error =
      metadata && !(metadata instanceof Error) && metadata.error ? metadata.error : metadata;
    console.error('NextAuth error:', {
      nextAuthCode: safeErrorCode({ code }),
      errorName: safeErrorName(error),
      code: safeErrorCode(error),
    });
  },
};

export const authOptions: NextAuthOptions = {
  ...authConfig,
  logger,
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider !== GOOGLE_PROVIDER_ID) {
        if (user?.id) {
          const guestId = await readGuestIdFromRequestScope();
          await recordFunnelEvent({
            type: 'LOGIN',
            userId: user.id,
            guestId,
            correlateGuest: true,
          });
        }
        return true;
      }

      const identity = verifiedGoogleIdentity(account.providerAccountId, profile);
      if (!identity) return false;

      let dbUser = await hideFailure('Sign-in failed', () =>
        prisma.user.findUnique({
          where: { googleSubject: identity.subject },
          select: { id: true, role: true, isGuest: true },
        })
      );
      if (dbUser?.isGuest) return false;

      let isNewUser = false;
      if (!dbUser) {
        const emailAccount = await hideFailure('Sign-in failed', () =>
          findGoogleEmailAccount(identity.email)
        );
        if (emailAccount) {
          return emailAccount.isGuest ? false : '/login?error=GoogleLinkRequired';
        }
        try {
          dbUser = await prisma.user.create({
            data: {
              email: identity.email,
              googleSubject: identity.subject,
              name: user.name || null,
              image: pictureForNewUser(user.image),
              password: null,
              emailVerified: new Date(),
            },
          });
          isNewUser = true;
        } catch (error) {
          if (isUniqueConstraintViolation(error)) return '/login?error=GoogleLinkRequired';
          throw hiddenFailure('Sign-in failed', error);
        }
      }

      // The JWT callback receives the authorized local ID on this same object.
      user.id = dbUser.id;
      user.role = dbUser.role;
      user.isGuest = false;

      const guestId = await readGuestIdFromRequestScope();
      await recordFunnelEvent({
        type: isNewUser ? 'REGISTER' : 'LOGIN',
        userId: dbUser.id,
        guestId,
        correlateGuest: true,
      });

      return true;
    },
    async jwt({ token, user, account }) {
      if (user) {
        // Initial issuance: stamp the immutable claim once. Refreshes below copy it unchanged.
        const sessionIssuedAt = currentSessionIssuedAtSeconds();
        token.sessionId = randomUUID();

        if (isGoogleAccount(account)) {
          // The signIn callback already resolved or created the row and set user.id to its
          // User.id. Identify it by that id; never look the account up by email again here.
          const dbUser = user.id
            ? await hideFailure('The account was not read', () =>
                prisma.user.findUnique({
                  where: { id: user.id },
                  select: { id: true, role: true, email: true, isGuest: true },
                })
              )
            : null;
          if (!dbUser || dbUser.isGuest) {
            throw new Error('Invalid OAuth user');
          }
          token.id = dbUser.id;
          token.sub = dbUser.id;
          token.role = dbUser.role;
          token.email = dbUser.email;
          token.isGuest = dbUser.isGuest;
          token.sessionIssuedAt = sessionIssuedAt;
          return token;
        }

        token.id = user.id;
        token.sub = user.id;
        token.role = (user as typeof user & { role?: string }).role ?? 'USER';
        token.email = user.email;
        token.isGuest = Boolean((user as typeof user & { isGuest?: boolean }).isGuest);
        token.sessionIssuedAt = sessionIssuedAt;
        return token;
      }

      // Refresh of an existing session. Identify strictly by the stable User.id (never by email)
      // and require the immutable issuance claim to be present and not older than the row itself.
      // Tokens without the claim (issued before it existed) are rejected: the user signs in again.
      const hasCompleteIdentity =
        typeof token.id === 'string' && token.id.length > 0 && token.sub === token.id;
      if (!hasCompleteIdentity || !isSessionIssuedAtClaim(token.sessionIssuedAt)) {
        throw new Error('Session token incomplete');
      }

      const { id } = token;
      const dbUser = await hideFailure('The account was not read', () =>
        prisma.user.findUnique({
          where: { id },
          select: { id: true, role: true, email: true, name: true, isGuest: true, createdAt: true },
        })
      );

      if (!dbUser || !isSessionTokenFreshForUser(token.sessionIssuedAt, dbUser.createdAt)) {
        throw new Error('Session user no longer valid');
      }

      // A guest token minted before the row was promoted in place (AGE-1667) keeps the same id and
      // passes the issuance check, so the stored isGuest claim is compared with the row here.
      // Checked before the claim is overwritten below.
      if (isGuestTokenSupersededByRow(token.isGuest, dbUser.isGuest)) {
        throw new Error('Guest session superseded by account');
      }

      token.role = dbUser.role;
      token.email = dbUser.email;
      // The header shows this name; without it an own change is visible only after a new sign-in.
      token.name = dbUser.name;
      token.isGuest = dbUser.isGuest;

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.role = token.role as string;
        session.user.isGuest = Boolean(token.isGuest);
      }
      if (isSessionIssuedAtClaim(token.sessionIssuedAt)) {
        session.sessionIssuedAt = token.sessionIssuedAt;
      }
      return session;
    },
  },
  providers,
};

/**
 * Reads the current session. The jwt callback throws for a token whose user row was deleted or
 * recreated, and next-auth does not catch that. Such a token is treated as signed out here, so a
 * stale guest cookie yields an anonymous caller (for example Start can mint a fresh guest) instead
 * of a 500 on every route.
 */
export async function auth() {
  try {
    return await getServerSession(authOptions);
  } catch (error) {
    console.warn('Session token rejected; treating caller as signed out', {
      errorName: safeErrorName(error),
    });
    return null;
  }
}
