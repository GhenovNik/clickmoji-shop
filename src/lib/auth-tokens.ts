import crypto from 'crypto';
import type { Prisma, User } from '@prisma/client';
import { prisma } from './prisma';
import { isValidEmail, normalizeEmail } from './auth-security';
import { isGuestEmail } from './guest';

const EMAIL_TOKEN_TTL_HOURS = 24;
const PASSWORD_RESET_TTL_HOURS = 1;

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export async function lockRecoveryAccount(tx: Prisma.TransactionClient, normalizedEmail: string) {
  // Count all matches before taking a lock. An ambiguous address never locks or selects an account.
  // Lock only the resolved row and recheck its address if a concurrent update changed it.
  const [user] = await tx.$queryRaw<Pick<User, 'id' | 'email' | 'emailVerified' | 'isGuest'>[]>`
    SELECT id, email, "emailVerified", "isGuest" FROM users
    WHERE lower(email) = ${normalizedEmail}
      AND id = (
        SELECT CASE WHEN count(*) = 1 THEN min(id) END
        FROM (SELECT id FROM users WHERE lower(email) = ${normalizedEmail} LIMIT 2) AS matches
      )
    FOR UPDATE
  `;
  return user && !user.isGuest ? user : null;
}

const hashAccountVerificationToken = (token: string, userId: string) =>
  hashToken(JSON.stringify(['email-verification', userId, token]));

type VerificationTokenClient = {
  emailVerificationToken: Prisma.TransactionClient['emailVerificationToken'];
};

/**
 * Creates a verification token for `email`. Pass a transaction client when the token must commit
 * or roll back together with the account change it verifies (guest promotion, AGE-1667): a
 * failed request then leaves no usable token behind.
 */
export async function createEmailVerificationToken(
  email: string,
  client: VerificationTokenClient = prisma,
  userId?: string
) {
  const normalizedEmail = normalizeEmail(email);
  const token = crypto.randomBytes(32).toString('hex');
  const hashedToken = userId ? hashAccountVerificationToken(token, userId) : hashToken(token);
  const expiresAt = new Date(Date.now() + EMAIL_TOKEN_TTL_HOURS * 60 * 60 * 1000);

  await client.emailVerificationToken.deleteMany({
    where: {
      OR: [{ email: normalizedEmail }, { expiresAt: { lt: new Date() } }],
    },
  });

  await client.emailVerificationToken.create({
    data: {
      email: normalizedEmail,
      token: hashedToken,
      expiresAt,
    },
  });

  return token;
}

export async function createRecoveryVerificationToken(normalizedEmail: string) {
  return prisma.$transaction(async (tx) => {
    const user = await lockRecoveryAccount(tx, normalizedEmail);
    if (!user || user.emailVerified) return null;

    const token = await createEmailVerificationToken(normalizedEmail, tx, user.id);
    return { email: user.email, token };
  });
}

export async function consumeEmailVerificationToken(email: string, token: string) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail) || isGuestEmail(normalizedEmail)) {
    return { success: false, reason: 'invalid' } as const;
  }
  return prisma.$transaction(async (tx) => {
    const user = await lockRecoveryAccount(tx, normalizedEmail);
    if (!user) return { success: false, reason: 'invalid' } as const;

    const boundDigest = hashAccountVerificationToken(token, user.id);
    const record = await tx.emailVerificationToken.findFirst({
      where: {
        email: normalizedEmail,
        // Address-only registration links retain their original exact-match behavior.
        token:
          user.email === normalizedEmail ? { in: [boundDigest, hashToken(token)] } : boundDigest,
      },
    });
    if (!record) return { success: false, reason: 'invalid' } as const;

    const claimed = await tx.emailVerificationToken.deleteMany({ where: { id: record.id } });
    if (claimed.count !== 1) return { success: false, reason: 'invalid' } as const;
    if (record.expiresAt < new Date()) return { success: false, reason: 'expired' } as const;

    await tx.user.update({ where: { id: user.id }, data: { emailVerified: new Date() } });
    return { success: true } as const;
  });
}

// Reset digests bind the link to a User.id. Legacy digests of the raw token alone cannot match.
const hashPasswordResetToken = (token: string, userId: string) =>
  hashToken(JSON.stringify(['password-reset', userId, token]));

export async function createPasswordResetToken(normalizedEmail: string) {
  return prisma.$transaction(async (tx) => {
    // Share the users-first lock order with redemption, password change, and deletion.
    const user = await lockRecoveryAccount(tx, normalizedEmail);
    if (!user) return null;

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_HOURS * 60 * 60 * 1000);

    await tx.passwordResetToken.deleteMany({
      where: {
        OR: [{ email: normalizedEmail }, { expiresAt: { lt: now } }],
      },
    });

    await tx.passwordResetToken.create({
      data: { email: normalizedEmail, token: hashPasswordResetToken(token, user.id), expiresAt },
    });

    return { email: user.email, token };
  });
}

export async function consumePasswordResetToken(
  email: string,
  token: string,
  userId: string,
  db: {
    passwordResetToken: Pick<
      Prisma.TransactionClient['passwordResetToken'],
      'findFirst' | 'deleteMany'
    >;
  }
) {
  const normalizedEmail = normalizeEmail(email);
  const hashedToken = hashPasswordResetToken(token, userId);
  const record = await db.passwordResetToken.findFirst({
    where: {
      email: normalizedEmail,
      token: hashedToken,
    },
  });

  if (!record) {
    return { success: false, reason: 'invalid' } as const;
  }

  if (record.expiresAt < new Date()) {
    await db.passwordResetToken.deleteMany({ where: { id: record.id } });
    return { success: false, reason: 'expired' } as const;
  }

  // Atomic claim: if a concurrent request already consumed or invalidated this token, count is 0.
  const deleted = await db.passwordResetToken.deleteMany({ where: { id: record.id } });
  if (deleted.count !== 1) {
    return { success: false, reason: 'invalid' } as const;
  }

  return { success: true } as const;
}
