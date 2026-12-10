import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { isValidEmail, normalizeEmail } from './auth-security';
import { isGuestEmail } from './guest';

const EMAIL_TOKEN_TTL_HOURS = 24;
const PASSWORD_RESET_TTL_HOURS = 1;

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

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
  client: VerificationTokenClient = prisma
) {
  const normalizedEmail = normalizeEmail(email);
  const token = crypto.randomBytes(32).toString('hex');
  const hashedToken = hashToken(token);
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

export async function consumeEmailVerificationToken(email: string, token: string) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail) || isGuestEmail(normalizedEmail)) {
    return { success: false, reason: 'invalid' } as const;
  }
  const hashedToken = hashToken(token);
  const record = await prisma.emailVerificationToken.findFirst({
    where: {
      email: normalizedEmail,
      token: hashedToken,
    },
  });

  if (!record) {
    return { success: false, reason: 'invalid' } as const;
  }

  if (record.expiresAt < new Date()) {
    await prisma.emailVerificationToken.delete({ where: { id: record.id } });
    return { success: false, reason: 'expired' } as const;
  }

  const updated = await prisma.user.updateMany({
    where: { email: normalizedEmail, isGuest: false },
    data: { emailVerified: new Date() },
  });

  await prisma.emailVerificationToken.delete({ where: { id: record.id } });

  if (updated.count === 0) {
    return { success: false, reason: 'invalid' } as const;
  }

  return { success: true } as const;
}

// Reset digests bind the link to a User.id. Legacy digests of the raw token alone cannot match.
const hashPasswordResetToken = (token: string, userId: string) =>
  hashToken(JSON.stringify(['password-reset', userId, token]));

export async function createPasswordResetToken(email: string, userId: string) {
  const normalizedEmail = normalizeEmail(email);

  return prisma.$transaction(async (tx) => {
    // Share the users-first lock order with redemption, password change, and deletion.
    const users = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE id = ${userId} AND email = ${normalizedEmail}
        AND "isGuest" = false FOR UPDATE
    `;
    if (users.length === 0) return null;

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_HOURS * 60 * 60 * 1000);

    await tx.passwordResetToken.deleteMany({
      where: {
        OR: [{ email: normalizedEmail }, { expiresAt: { lt: now } }],
      },
    });

    await tx.passwordResetToken.create({
      data: { email: normalizedEmail, token: hashPasswordResetToken(token, userId), expiresAt },
    });

    return token;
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
