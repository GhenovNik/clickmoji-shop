import { NextResponse } from 'next/server';
import { createRecoveryVerificationToken } from '@/lib/auth-tokens';
import { isEmailVerificationRequired, sendVerificationEmail } from '@/lib/email';
import { isGuestEmail } from '@/lib/guest';
import { returnPath } from '@/lib/return-path';
import {
  checkRateLimit,
  getClientIp,
  getRequestLocale,
  getServerTranslator,
  isValidEmail,
  normalizeEmail,
  rateLimitResponse,
} from '@/lib/auth-security';
import { logFailure } from '@/lib/log-failure';

export async function POST(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    if (!isEmailVerificationRequired()) {
      return NextResponse.json({ message: t('api.auth.verificationNotRequired') });
    }

    const { email, callbackUrl } = await request.json();
    const normalizedEmail = normalizeEmail(email || '');
    const ip = getClientIp(request);

    const ipLimit = await checkRateLimit({
      key: `auth:resend:ip:${ip}`,
      limit: 10,
      windowMs: 60 * 60 * 1000,
    });
    if (!ipLimit.allowed) {
      return rateLimitResponse(ipLimit.resetAt, locale);
    }

    const emailLimit = await checkRateLimit({
      key: `auth:resend:email:${normalizedEmail || 'missing'}`,
      limit: 5,
      windowMs: 60 * 60 * 1000,
    });
    if (!emailLimit.allowed) {
      return rateLimitResponse(emailLimit.resetAt, locale);
    }

    if (!normalizedEmail) {
      return NextResponse.json({ error: t('api.auth.emailRequired') }, { status: 400 });
    }

    if (!isValidEmail(normalizedEmail) || isGuestEmail(normalizedEmail)) {
      return NextResponse.json({ message: t('api.auth.emailSentIfExists') });
    }

    const delivery = await createRecoveryVerificationToken(normalizedEmail);
    if (delivery) {
      try {
        await sendVerificationEmail({ ...delivery, locale, returnTo: returnPath(callbackUrl) });
      } catch (sendError) {
        // The answer must not depend on whether the account exists, so only the log tells them apart.
        // Errors of the email module carry no address or token; a stack is not needed here.
        console.error(
          'Verification email was not resent:',
          sendError instanceof Error ? sendError.message : 'unknown'
        );
      }
    }

    return NextResponse.json({ message: t('api.auth.emailSentIfExists') });
  } catch (error) {
    logFailure('Resend verification error:', error);
    return NextResponse.json({ error: t('api.auth.emailSendFailed') }, { status: 500 });
  }
}
