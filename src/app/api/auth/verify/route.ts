import { NextResponse } from 'next/server';
import { consumeEmailVerificationToken } from '@/lib/auth-tokens';
import { normalizeEmail } from '@/lib/auth-security';
import { logFailure } from '@/lib/log-failure';
import { RETURN_PATH_PARAM, returnPath } from '@/lib/return-path';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const token = searchParams.get('token');
  const email = normalizeEmail(searchParams.get('email') || '');
  const loginUrl = new URL('/login', request.url);
  // Whatever happens to the token, the person still came from there.
  const returnTo = returnPath(searchParams.get(RETURN_PATH_PARAM));
  if (returnTo) loginUrl.searchParams.set(RETURN_PATH_PARAM, returnTo);

  if (!token || !email) {
    loginUrl.searchParams.set('verified', 'invalid');
    return NextResponse.redirect(loginUrl);
  }

  try {
    const result = await consumeEmailVerificationToken(email, token);
    loginUrl.searchParams.set('verified', result.success ? 'true' : result.reason);
  } catch (error) {
    logFailure('Email verification error:', error);
    loginUrl.searchParams.set('verified', 'error');
  }

  return NextResponse.redirect(loginUrl);
}
