import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/auth-guards';
import { isSessionTokenValidForRow } from '@/lib/guest';
import { getRequestLocale, getServerTranslator } from '@/lib/auth-security';
import { starterListData } from '@/lib/starter-lists';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { logFailure } from '@/lib/log-failure';

// POST /api/lists/init - when the caller has no list, create the starter lists of an account or the
// one list of a guest, named in the language of the request.
export async function POST(request: Request) {
  const t = getServerTranslator(getRequestLocale(request));
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    // Two overlapping requests must not both create the starter set. Lock the caller's user row
    // first: a second transaction waits on it and, at Read Committed, reads the lists committed
    // by the first one after the lock is released.
    const outcome = await prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ isGuest: boolean; createdAt: Date }[]>`
        SELECT "isGuest", "createdAt" FROM users WHERE id = ${session.user.id} FOR UPDATE`;

      // The row may have changed while this request waited: a guest who became an account, or a
      // deleted user. The locked row can only refuse the session, never add a right to it.
      const claims = { sessionIssuedAt: session.sessionIssuedAt, isGuest: session.user.isGuest };
      if (!row || !isSessionTokenValidForRow(claims, row)) return 'stale';

      // Do not duplicate lists for initialized accounts.
      const existingLists = await tx.list.findMany({
        where: {
          userId: session.user.id,
        },
      });

      if (existingLists.length > 0) return 'exists';

      // Create the starter lists.
      await tx.list.createMany({
        data: starterListData(t, session.user.id, { isGuest: row.isGuest }),
      });

      return 'created';
    });

    if (outcome === 'stale') {
      return NextResponse.json({ error: await apiText(request, 'unauthorized') }, { status: 401 });
    }
    if (outcome === 'exists') {
      return NextResponse.json({ message: await apiText(request, 'listsAlreadyExist') });
    }

    await recordFunnelEvent({
      type: 'LIST_CREATE',
      userId: session.user.id,
      guestId: getGuestIdFromRequest(request),
    });

    const lists = await prisma.list.findMany({
      where: {
        userId: session.user.id,
      },
      include: {
        _count: {
          select: {
            items: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    return NextResponse.json(lists);
  } catch (error) {
    logFailure('Error initializing lists:', error);
    return NextResponse.json({ error: await apiText(request, 'initListsFailed') }, { status: 500 });
  }
}
