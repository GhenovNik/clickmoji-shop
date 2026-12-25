import { Resend } from 'resend';
import { createTranslator } from 'next-intl';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { getAppBaseUrl } from './app-url';
import { isGuestEmail } from './guest';
import { withReturnPath } from './return-path';

const resendApiKey = process.env.RESEND_API_KEY;
const resendFromEmail = process.env.RESEND_FROM_EMAIL;
const appUrl = getAppBaseUrl();

const resend = resendApiKey ? new Resend(resendApiKey) : null;

export type EmailContent = { subject: string; text: string; html: string };

// Every email goes out in the language of the request that triggered it.
type EmailRequest = { email: string; token: string; locale: Locale };
// The checked return address of a registration goes on through its confirmation link.
type VerificationRequest = EmailRequest & { returnTo?: string | null };

export function isEmailServiceConfigured(): boolean {
  return Boolean(resendApiKey && resendFromEmail);
}

export function isEmailVerificationRequired(): boolean {
  const override = process.env.AUTH_REQUIRE_EMAIL_VERIFICATION;
  if (override === 'true') return true;
  if (override === 'false') return false;
  return isEmailServiceConfigured();
}

function emailTranslator(locale: Locale) {
  return createTranslator({ locale, messages: messages[locale], namespace: 'email' });
}

function linkWithCredentials(path: string, { email, token }: { email: string; token: string }) {
  const url = new URL(path, appUrl);
  url.searchParams.set('token', token);
  url.searchParams.set('email', email);
  return url.toString();
}

export function buildVerificationEmail({
  email,
  token,
  locale,
  returnTo,
}: VerificationRequest): EmailContent {
  const t = emailTranslator(locale);
  const verifyUrl = withReturnPath(
    linkWithCredentials('/api/auth/verify', { email, token }),
    returnTo
  );

  return {
    subject: t('verification.subject'),
    text: t('verification.text', { url: verifyUrl }),
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111;">
        <h2 style="margin: 0 0 12px;">${t('verification.heading')}</h2>
        <p style="margin: 0 0 16px;">${t('verification.intro')}</p>
        <p style="margin: 0 0 24px;">
          <a href="${verifyUrl}" style="background: #2563eb; color: #fff; padding: 10px 16px; border-radius: 8px; text-decoration: none;">${t('verification.button')}</a>
        </p>
        <p style="margin: 0; font-size: 13px; color: #555;">${t('fallbackLink', { url: verifyUrl })}</p>
      </div>
    `,
  };
}

export function buildPasswordResetEmail({ email, token, locale }: EmailRequest): EmailContent {
  const t = emailTranslator(locale);
  const resetUrl = linkWithCredentials('/reset-password', { email, token });

  return {
    subject: t('passwordReset.subject'),
    text: t('passwordReset.text', { url: resetUrl }),
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111;">
        <h2 style="margin: 0 0 12px;">${t('passwordReset.heading')}</h2>
        <p style="margin: 0 0 16px;">${t('passwordReset.intro')}</p>
        <p style="margin: 0 0 24px;">
          <a href="${resetUrl}" style="background: #2563eb; color: #fff; padding: 10px 16px; border-radius: 8px; text-decoration: none;">${t('passwordReset.button')}</a>
        </p>
        <p style="margin: 0 0 12px; font-size: 13px; color: #555;">${t('passwordReset.expiry')}</p>
        <p style="margin: 0; font-size: 13px; color: #555;">${t('fallbackLink', { url: resetUrl })}</p>
      </div>
    `,
  };
}

async function send(email: string, content: EmailContent) {
  if (isGuestEmail(email)) {
    throw new Error('Refusing outbound email to guest placeholder address');
  }
  if (!resend || !resendFromEmail) {
    throw new Error('Resend is not configured');
  }

  const configuredSender = resendFromEmail.trim();
  const address = configuredSender.match(/<([^<>]+)>$/)?.[1] ?? configuredSender;
  let result: Awaited<ReturnType<typeof resend.emails.send>>;
  try {
    result = await resend.emails.send({
      from: `ClickMoji <${address}>`,
      to: email,
      ...content,
    });
  } catch (thrown) {
    // The message of the exception may quote the request, so only its name goes on.
    const name = thrown instanceof Error ? thrown.name : '';
    throw new Error(`Resend request failed (${/^[A-Za-z]+$/.test(name) ? name : 'unknown'})`);
  }
  // Resend reports a refusal in `error` and does not throw.
  const { data, error } = result;
  if (error || !data?.id) {
    // Callers log this error: Resend's own message may quote the recipient, so it is left out.
    const name = /^[a-z_]+$/.test(error?.name ?? '') ? error?.name : 'unknown';
    const status = typeof error?.statusCode === 'number' ? error.statusCode : 'no status';
    throw new Error(`Resend did not accept the email (${name}, ${status})`);
  }
}

export async function sendVerificationEmail(request: VerificationRequest) {
  await send(request.email, buildVerificationEmail(request));
}

export async function sendPasswordResetEmail(request: EmailRequest) {
  await send(request.email, buildPasswordResetEmail(request));
}
