import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { checkListName, LIST_NAME_MAX_LENGTH } from '@/lib/list-name';
import { prisma } from '@/lib/prisma';
import { OWNED_VARIANT_OMIT, PRODUCT_OMIT } from '@/lib/catalog-omit';
import { requireUser } from '@/lib/auth-guards';
import { markVariant, variantOfItemProduct, visibleItemsWhere } from '@/lib/product-visibility';
import { logFailure } from '@/lib/log-failure';

// GET /api/lists/[listId] - fetch a shopping list.
export async function GET(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { listId } = await params;

    const list = await prisma.list.findFirst({
      where: {
        id: listId,
        userId: session.user.id,
      },
      include: {
        items: {
          where: visibleItemsWhere(session.user.id),
          include: {
            product: {
              omit: PRODUCT_OMIT,
              include: {
                category: true,
              },
            },
            variant: { omit: OWNED_VARIANT_OMIT },
          },
        },
        _count: {
          select: {
            items: { where: visibleItemsWhere(session.user.id) },
          },
        },
      },
    });

    if (!list) {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }

    // The item's product is visible, but a legacy variant may belong to another product (possibly
    // another user's private one) or to another person. Such a variant is neither serialized nor
    // identified.
    const items = list.items.map((item) => {
      const variant = variantOfItemProduct(item.variant, item.productId, session.user.id);
      return {
        ...item,
        variantId: variant?.id ?? null,
        variant: variant && markVariant(variant, session.user.id),
      };
    });

    return NextResponse.json({ ...list, items });
  } catch (error) {
    logFailure('Error fetching list:', error);
    return NextResponse.json({ error: await apiText(request, 'fetchListFailed') }, { status: 500 });
  }
}

// PUT /api/lists/[listId] - update a shopping list.
export async function PUT(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { listId } = await params;
    const { name, isActive } = await request.json();
    // A request without a name keeps the stored one, also an old one over the limit.
    const checked = name === undefined ? null : checkListName(name);
    if (checked && 'issue' in checked) {
      return NextResponse.json(
        { error: await apiText(request, checked.issue, { max: LIST_NAME_MAX_LENGTH }) },
        { status: 400 }
      );
    }

    const list = await prisma.$transaction(async (tx) => {
      const existingList = await tx.list.findFirst({
        where: {
          id: listId,
          userId: session.user.id,
        },
      });

      if (!existingList) {
        return null;
      }

      if (isActive && !existingList.isActive) {
        await tx.list.updateMany({
          where: {
            userId: session.user.id,
            isActive: true,
            id: {
              not: listId,
            },
          },
          data: {
            isActive: false,
          },
        });
      }

      return tx.list.update({
        where: {
          id: listId,
        },
        data: {
          ...(checked && { name: checked.name }),
          ...(isActive !== undefined && { isActive }),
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

    if (!list) {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }

    return NextResponse.json(list);
  } catch (error) {
    logFailure('Error updating list:', error);
    return NextResponse.json(
      { error: await apiText(request, 'updateListFailed') },
      { status: 500 }
    );
  }
}

// DELETE /api/lists/[listId] - delete a shopping list.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ listId: string }> }
) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { listId } = await params;

    const deletedList = await prisma.$transaction(async (tx) => {
      const list = await tx.list.findFirst({
        where: {
          id: listId,
          userId: session.user.id,
        },
      });

      if (!list) {
        return null;
      }

      await tx.list.delete({
        where: {
          id: listId,
        },
      });

      if (list.isActive) {
        const firstList = await tx.list.findFirst({
          where: {
            userId: session.user.id,
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });

        if (firstList) {
          await tx.list.update({
            where: {
              id: firstList.id,
            },
            data: {
              isActive: true,
            },
          });
        }
      }

      return list;
    });

    if (!deletedList) {
      return NextResponse.json({ error: await apiText(request, 'listNotFound') }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logFailure('Error deleting list:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteListFailed') },
      { status: 500 }
    );
  }
}
