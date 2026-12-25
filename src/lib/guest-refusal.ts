import { NextResponse } from 'next/server';
import type { Session } from 'next-auth';
import { apiText } from '@/lib/api-messages';

/**
 * The refusal of a guest at a method that needs an account (AGE-2113; the methods are in
 * docs/guest-shopping.md). Call it right after `requireUser`, before the body, a rate limit, a quota
 * or a model: `isGuest` of that session comes from the database row. It only refuses guests; null
 * gives no right to anybody.
 */
export async function guestRefusal(
  session: Session,
  request: Request | undefined
): Promise<NextResponse | null> {
  if (!session.user.isGuest) return null;
  return NextResponse.json(
    { code: 'GUEST_ACCOUNT', error: await apiText(request, 'guestAccountRequired') },
    { status: 403 }
  );
}
