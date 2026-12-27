import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { checkListName, LIST_NAME_MAX_LENGTH, shortenListName } from '@/lib/list-name';
import { prisma } from '@/lib/prisma';
import { HISTORY_ITEM_OMIT } from '@/lib/catalog-omit';
import { requireUser } from '@/lib/auth-guards';
import { guestRefusal } from '@/lib/guest-refusal';
import { visibleProductsWhere, visibleVariantsWhere } from '@/lib/product-visibility';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { lockVisibleCards } from '@/lib/services/own-link-visibility';
import { logFailure } from '@/lib/log-failure';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ historyId: string }> }
) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;
    const refusal = await guestRefusal(session, request);
    if (refusal) return refusal;

    const { historyId } = await params;
    const body = await request.json().catch(() => ({}));
    const requestedName = (body as { name?: unknown } | null)?.name;

    const history = await prisma.listHistory.findUnique({
      where: { id: historyId, userId: session.user.id },
      include: { items: { omit: HISTORY_ITEM_OMIT } },
    });

    if (!history) {
      return NextResponse.json(
        { error: await apiText(request, 'historyNotFound') },
        { status: 404 }
      );
    }

    // A name from the request is checked; the snapshot's own may be older than the limit, and a
    // purchase must not become impossible to restore because of it.
    const checked = checkListName(
      requestedName === undefined ? shortenListName(history.listName?.trim() ?? '') : requestedName
    );
    if ('issue' in checked) {
      return NextResponse.json(
        { error: await apiText(request, checked.issue, { max: LIST_NAME_MAX_LENGTH }) },
        { status: 400 }
      );
    }

    const productIds = history.items
      .map((item) => item.productId)
      .filter((id): id is string => !!id);
    const variantIds = history.items
      .map((item) => item.variantId)
      .filter((id): id is string => !!id);

    const [products, variants] = await Promise.all([
      prisma.product.findMany({
        where: { id: { in: productIds }, ...visibleProductsWhere({ userId: session.user.id }) },
        select: { id: true },
      }),
      prisma.productVariant.findMany({
        where: { id: { in: variantIds }, ...visibleVariantsWhere({ userId: session.user.id }) },
        select: { id: true, productId: true },
      }),
    ]);

    const productSet = new Set(products.map((product) => product.id));
    const variantMap = new Map(variants.map((variant) => [variant.id, variant.productId]));

    const itemsToCreate = history.items
      .filter((item) => item.productId && productSet.has(item.productId))
      .map((item) => ({
        productId: item.productId as string,
        variantId:
          item.variantId && variantMap.get(item.variantId) === item.productId
            ? item.variantId
            : null,
        note: item.note || null,
        isPurchased: false,
      }));

    // The list and its items are created together: if an insert fails (for example a product
    // deleted after the lookup above), no empty or half-filled list is left behind.
    const { list, added } = await prisma.$transaction(async (tx) => {
      const created = await tx.list.create({
        data: {
          userId: session.user.id,
          name: checked.name,
          isActive: false,
        },
      });

      // Asked again where nothing can go any more: what was deleted meanwhile is skipped.
      const seen = await lockVisibleCards(
        tx,
        session.user.id,
        itemsToCreate.map((item) => item.productId),
        itemsToCreate.flatMap((item) => (item.variantId ? [item.variantId] : []))
      );
      const rows = itemsToCreate
        .filter((item) => seen.products.has(item.productId))
        .map((item) => ({
          ...item,
          variantId:
            item.variantId && seen.variants.get(item.variantId) === item.productId
              ? item.variantId
              : null,
          listId: created.id,
        }));

      if (rows.length > 0) {
        await tx.item.createMany({ data: rows });
      }

      return { list: created, added: rows.length };
    });

    const guestId = getGuestIdFromRequest(request);
    await recordFunnelEvent({
      type: 'LIST_CREATE',
      userId: session.user.id,
      guestId,
    });
    if (added > 0) {
      await recordFunnelEvent({
        type: 'ITEM_ADD',
        userId: session.user.id,
        guestId,
      });
    }

    return NextResponse.json({
      listId: list.id,
      createdCount: added,
      skippedCount: history.items.length - added,
    });
  } catch (error) {
    logFailure('Error restoring history:', error);
    return NextResponse.json(
      { error: await apiText(request, 'restoreHistoryFailed') },
      { status: 500 }
    );
  }
}
