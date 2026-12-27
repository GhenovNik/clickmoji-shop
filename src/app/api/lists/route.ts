import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { checkListName, LIST_NAME_MAX_LENGTH } from '@/lib/list-name';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/auth-guards';
import { guestRefusal } from '@/lib/guest-refusal';
import { visibleItemsWhere } from '@/lib/product-visibility';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { logFailure } from '@/lib/log-failure';

// GET /api/lists - list the current user's shopping lists.
export async function GET(request?: Request) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const lists = await prisma.list.findMany({
      where: {
        userId: session.user.id,
      },
      include: {
        _count: {
          select: {
            items: { where: visibleItemsWhere(session.user.id) },
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    return NextResponse.json(lists);
  } catch (error) {
    logFailure('Error fetching lists:', error);
    return NextResponse.json(
      { error: await apiText(request, 'fetchListsFailed') },
      { status: 500 }
    );
  }
}

// POST /api/lists - create a shopping list.
export async function POST(request: Request) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;
    const refusal = await guestRefusal(session, request);
    if (refusal) return refusal;

    const { name, isActive } = await request.json();

    const checked = checkListName(name);
    if ('issue' in checked) {
      return NextResponse.json(
        { error: await apiText(request, checked.issue, { max: LIST_NAME_MAX_LENGTH }) },
        { status: 400 }
      );
    }

    const list = await prisma.$transaction(async (tx) => {
      if (isActive) {
        await tx.list.updateMany({
          where: {
            userId: session.user.id,
            isActive: true,
          },
          data: {
            isActive: false,
          },
        });
      }

      return tx.list.create({
        data: {
          name: checked.name,
          isActive: Boolean(isActive),
          userId: session.user.id,
        },
        include: {
          _count: {
            select: {
              items: true,
            },
          },
        },
      });
    });

    await recordFunnelEvent({
      type: 'LIST_CREATE',
      userId: session.user.id,
      guestId: getGuestIdFromRequest(request),
    });

    return NextResponse.json(list);
  } catch (error) {
    logFailure('Error creating list:', error);
    return NextResponse.json(
      { error: await apiText(request, 'createListFailed') },
      { status: 500 }
    );
  }
}
