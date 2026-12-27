import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { PRODUCT_OMIT } from '@/lib/catalog-omit';
import { requireUser } from '@/lib/auth-guards';
import { visibleProductsWhere, visibleVariantsWhere } from '@/lib/product-visibility';
import { lockOwnedList } from '@/lib/list-lock';
import { lockVisibleCards } from '@/lib/services/own-link-visibility';
import { getRequestLocale, getServerTranslator } from '@/lib/auth-security';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { logFailure } from '@/lib/log-failure';

// Upper bound for one request; the largest category has far fewer products than this.
const MAX_ITEMS_PER_BATCH = 100;

type NewItem = { productId: string; variantId: string | null; note: string | null };

function parseItem(raw: unknown): NewItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const { productId, variantId, note } = raw as Record<string, unknown>;
  if (typeof productId !== 'string' || productId.length === 0) return null;
  if (variantId != null && typeof variantId !== 'string') return null;
  if (note != null && typeof note !== 'string') return null;
  return { productId, variantId: variantId || null, note: note || null };
}

// POST /api/lists/[listId]/items - add products to a shopping list.
// The whole batch is validated before the first write and written in one transaction, so a
// request either adds every item or none of them.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { listId } = await params;

    // Scope every mutation to a list owned by the current user.
    const list = await prisma.list.findUnique({
      where: {
        id: listId,
        userId: session.user.id,
      },
    });

    if (!list) {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }

    const { items } = await request.json();

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: await apiText(request, 'itemsRequired') }, { status: 400 });
    }

    if (items.length > MAX_ITEMS_PER_BATCH) {
      return NextResponse.json(
        { error: await apiText(request, 'tooManyItems', { max: MAX_ITEMS_PER_BATCH }) },
        { status: 400 }
      );
    }

    const newItems = items.map(parseItem);
    if (newItems.some((item) => item === null)) {
      return NextResponse.json(
        { error: await apiText(request, 'itemProductIdRequired') },
        { status: 400 }
      );
    }
    const batch = newItems as NewItem[];

    // One lookup for all products and one for all variants, whatever the batch size.
    const productIds = [...new Set(batch.map((item) => item.productId))];
    const variantIds = [
      ...new Set(batch.map((item) => item.variantId).filter((id): id is string => !!id)),
    ];
    const [visibleProducts, variants] = await Promise.all([
      prisma.product.findMany({
        where: { id: { in: productIds }, ...visibleProductsWhere({ userId: session.user.id }) },
        select: { id: true },
      }),
      variantIds.length > 0
        ? prisma.productVariant.findMany({
            where: {
              id: { in: variantIds },
              ...visibleVariantsWhere({ userId: session.user.id }),
            },
            select: { id: true, productId: true },
          })
        : Promise.resolve([]),
    ]);
    const visibleIds = new Set(visibleProducts.map((product) => product.id));
    const variantProduct = new Map(variants.map((variant) => [variant.id, variant.productId]));

    for (const item of batch) {
      // Reject products that no longer exist or are another user's private product.
      if (!visibleIds.has(item.productId)) {
        console.error('❌ Product not found:', item.productId);
        return NextResponse.json(
          { error: await apiText(request, 'productNotFound') },
          { status: 404 }
        );
      }

      if (item.variantId && variantProduct.get(item.variantId) !== item.productId) {
        return NextResponse.json(
          { error: await apiText(request, 'variantMismatch') },
          { status: 400 }
        );
      }
    }

    // Duplicate products are allowed when users need separate notes. The insert runs under the
    // list lock shared by every change to the list's items (see lockOwnedList).
    const createdItems = await prisma.$transaction(async (tx) => {
      if (!(await lockOwnedList(tx, listId, session.user.id))) return null;
      // Asked again where nothing can go any more: the product may have been deleted meanwhile.
      const seen = await lockVisibleCards(tx, session.user.id, productIds, variantIds);
      if (!productIds.every((id) => seen.products.has(id))) return 'no-product' as const;
      if (
        batch.some((item) => item.variantId && seen.variants.get(item.variantId) !== item.productId)
      ) {
        return 'no-variant' as const;
      }
      return tx.item.createManyAndReturn({
        data: batch.map((item) => ({
          listId,
          productId: item.productId,
          variantId: item.variantId,
          note: item.note,
        })),
        include: {
          product: {
            omit: PRODUCT_OMIT,
            include: {
              category: true,
            },
          },
        },
      });
    });

    if (!createdItems) {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }
    if (createdItems === 'no-product') {
      return NextResponse.json(
        { error: await apiText(request, 'productNotFound') },
        { status: 404 }
      );
    }
    if (createdItems === 'no-variant') {
      return NextResponse.json(
        { error: await apiText(request, 'variantMismatch') },
        { status: 400 }
      );
    }

    if (createdItems.length > 0) {
      await recordFunnelEvent({
        type: 'ITEM_ADD',
        userId: session.user.id,
        guestId: getGuestIdFromRequest(request),
      });
    }

    return NextResponse.json({
      createdItems,
      message: getServerTranslator(getRequestLocale(request))('api.lists.itemsAdded', {
        count: createdItems.length,
      }),
    });
  } catch (error) {
    logFailure('Error adding items to list:', error);
    return NextResponse.json({ error: await apiText(request, 'addItemsFailed') }, { status: 500 });
  }
}
