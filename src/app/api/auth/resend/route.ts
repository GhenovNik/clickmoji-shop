import { NextResponse } from 'next/server';
import { createRecoveryVerificationToken } from '@/lib/auth-tokens';
import { isEmailVerificationRequired, sendVerificationEmail } from '@/lib/email';
import { isGuestEmail } from '@/lib/guest';
import {
  checkRateLimit,
  getClientIp,
  getRequestLocale,
  getServerTranslator,
  isValidEmail,
  normalizeEmail,
  rateLimitResponse,
} from '@/lib/auth-security';

export async function POST(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    if (!isEmailVerificationRequired()) {
      return NextResponse.json({ message: t('api.auth.verificationNotRequired') });
    }

    const { email } = await request.json();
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
    if (!delivery) {
      return NextResponse.json({ message: t('api.auth.emailSentIfExists') });
    }

    await sendVerificationEmail({ ...delivery, locale });

    return NextResponse.json({ message: t('api.auth.emailSent') });
  } catch (error) {
    console.error('Resend verification error:', error);
    return NextResponse.json({ error: t('api.auth.emailSendFailed') }, { status: 500 });
  }
}
