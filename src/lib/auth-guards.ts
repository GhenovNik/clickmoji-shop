import { NextResponse } from 'next/server';
import type { Session } from 'next-auth';
import { auth } from '@/lib/auth';
import {
  ADMIN_OWNER_REFUSAL_CODES,
  adminOwnerRefusal,
  type AdminOwnerRefusal,
} from '@/lib/admin-owner';
import { prisma } from '@/lib/prisma';
import { apiText } from '@/lib/api-messages';
import { hideFailure, safeErrorName } from '@/lib/log-failure';
import { recordGuestActivity } from '@/lib/guest-activity';
import { GUEST_ACTIVITY_TOUCH_INTERVAL_MS, isSessionTokenValidForRow } from '@/lib/guest';

type GuardResult = { session: Session } | NextResponse;

/**
 * Administration access for the current request (AGE-2094). `denied` keeps the responses of the
 * role and guest rules; `refused` is a non-guest ADMIN that is not the configured owner.
 */
export type AdminAccess =
  | { status: 'owner'; session: Session }
  | { status: 'refused'; reason: AdminOwnerRefusal; accountId: string }
  | { status: 'denied'; response: NextResponse };

export async function readAdminAccess(): Promise<AdminAccess> {
  let result: Awaited<ReturnType<typeof readCurrentUser>>;
  try {
    result = await readCurrentUser();
  } catch {
    const error = await apiText(undefined, 'unauthorized');
    return { status: 'denied', response: NextResponse.json({ error }, { status: 503 }) };
  }
  if (result instanceof NextResponse) return { status: 'denied', response: result };

  if (result.session.user.role !== 'ADMIN' || result.session.user.isGuest) {
    const error = await apiText(undefined, 'unauthorized');
    return { status: 'denied', response: NextResponse.json({ error }, { status: 401 }) };
  }

  // Checked after the role and guest rules, so a refusal reason reaches only administrators.
  const reason = adminOwnerRefusal(result.dbUser.id);
  if (reason) return { status: 'refused', reason, accountId: result.dbUser.id };

  return { status: 'owner', session: result.session };
}

export async function requireAdmin(): Promise<GuardResult> {
  const access = await readAdminAccess();
  if (access.status === 'denied') return access.response;
  if (access.status === 'refused') {
    const key =
      access.reason === 'not_configured' ? 'adminOwnerNotConfigured' : 'adminOwnerMismatch';
    return NextResponse.json(
      { error: await apiText(undefined, key), code: ADMIN_OWNER_REFUSAL_CODES[access.reason] },
      { status: 403 }
    );
  }

  return { session: access.session };
}

async function readCurrentUser() {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: await apiText(undefined, 'unauthorized') }, { status: 401 });
  }

  const dbUser = await hideFailure('The account was not read', () =>
    prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        role: true,
        isGuest: true,
        guestLastActiveAt: true,
        createdAt: true,
      },
    })
  );

  if (
    !dbUser ||
    !isSessionTokenValidForRow(
      { sessionIssuedAt: session.sessionIssuedAt, isGuest: session.user.isGuest },
      dbUser
    )
  ) {
    return NextResponse.json({ error: await apiText(undefined, 'unauthorized') }, { status: 401 });
  }

  return {
    dbUser,
    session: {
      ...session,
      user: {
        ...session.user,
        id: dbUser.id,
        role: dbUser.role,
        isGuest: dbUser.isGuest,
      },
    },
  };
}

export async function requireUser(): Promise<GuardResult> {
  const result = await readCurrentUser();
  if (result instanceof NextResponse) return result;
  const { dbUser } = result;
  if (dbUser.isGuest) {
    const now = new Date();
    const shouldTouch =
      !dbUser.guestLastActiveAt ||
      now.getTime() - dbUser.guestLastActiveAt.getTime() >= GUEST_ACTIVITY_TOUCH_INTERVAL_MS;
    if (shouldTouch) {
      // The request is served only after the activity is persisted. A failed write is not
      // swallowed, and a guest row that is already gone (cleanup at the cutoff) is not revived.
      let recorded: boolean;
      try {
        recorded = await recordGuestActivity(dbUser.id, now);
      } catch (error) {
        console.error('Guest activity update failed:', {
          errorName: safeErrorName(error),
        });
        return NextResponse.json(
          { error: await apiText(undefined, 'guestActivityFailed') },
          { status: 503 }
        );
      }
      if (!recorded) {
        return NextResponse.json(
          { error: await apiText(undefined, 'unauthorized') },
          { status: 401 }
        );
      }
    }
  }

  return { session: result.session };
}
