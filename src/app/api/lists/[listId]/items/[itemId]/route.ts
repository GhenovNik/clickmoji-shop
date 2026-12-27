import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { PRODUCT_OMIT } from '@/lib/catalog-omit';
import { requireUser } from '@/lib/auth-guards';
import { variantOfItemProduct, visibleItemsWhere } from '@/lib/product-visibility';
import { lockOwnedList } from '@/lib/list-lock';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { logFailure } from '@/lib/log-failure';

// PUT /api/lists/[listId]/items/[itemId] - update a list item.
// Runs under the list lock shared by every change to the list's items (see lockOwnedList), so an
// update cannot slip between the snapshot read and the delete of a concurrent list completion.
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ listId: string; itemId: string }> }
) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { listId, itemId } = await params;
    const { isPurchased, note } = await request.json();

    const result = await prisma.$transaction(async (tx) => {
      // Scope the mutation to a list owned by the current user.
      if (!(await lockOwnedList(tx, listId, session.user.id))) return 'list-not-found' as const;

      // A legacy item of another user's private product is neither updated nor returned.
      const existingItem = await tx.item.findFirst({
        where: { id: itemId, listId, ...visibleItemsWhere(session.user.id) },
        select: { id: true, isPurchased: true },
      });

      if (!existingItem) return 'item-not-found' as const;

      const updatedItem = await tx.item.update({
        where: {
          id: itemId,
          listId: listId,
        },
        data: {
          ...(isPurchased !== undefined && {
            isPurchased,
            ...(isPurchased && { purchasedAt: new Date() }),
            ...(!isPurchased && { purchasedAt: null }),
          }),
          ...(note !== undefined && { note }),
        },
        include: {
          variant: { select: { id: true, productId: true, createdById: true } },
          product: {
            omit: PRODUCT_OMIT,
            include: {
              category: true,
            },
          },
        },
      });

      const { variant, ...item } = updatedItem;
      return {
        status: 'updated' as const,
        item: {
          ...item,
          variantId: variantOfItemProduct(variant, item.productId, session.user.id)?.id ?? null,
        },
        transitionedToPurchased: !existingItem.isPurchased && Boolean(updatedItem.isPurchased),
      };
    });

    if (result === 'list-not-found') {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }

    if (result === 'item-not-found') {
      return NextResponse.json({ error: await apiText(request, 'itemNotFound') }, { status: 404 });
    }

    if (result.transitionedToPurchased) {
      await recordFunnelEvent({
        type: 'ITEM_PURCHASE',
        userId: session.user.id,
        guestId: getGuestIdFromRequest(request),
      });
    }

    return NextResponse.json(result.item);
  } catch (error) {
    logFailure('Error updating item:', error);
    return NextResponse.json(
      { error: await apiText(request, 'updateItemFailed') },
      { status: 500 }
    );
  }
}

// DELETE /api/lists/[listId]/items/[itemId] - delete a list item, under the same list lock.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ listId: string; itemId: string }> }
) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { listId, itemId } = await params;

    const found = await prisma.$transaction(async (tx) => {
      // Scope the mutation to a list owned by the current user.
      if (!(await lockOwnedList(tx, listId, session.user.id))) return false;

      await tx.item.deleteMany({
        where: {
          id: itemId,
          listId: listId,
        },
      });
      return true;
    });

    if (!found) {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logFailure('Error deleting item:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteItemFailed') },
      { status: 500 }
    );
  }
}
