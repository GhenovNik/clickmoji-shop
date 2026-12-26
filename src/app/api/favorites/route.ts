import { NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { PRODUCT_OMIT } from '@/lib/catalog-omit';
import { requireUser } from '@/lib/auth-guards';
import { guestRefusal } from '@/lib/guest-refusal';
import {
  isVisibleProduct,
  markVariant,
  variantsOfVisibleProductsWhere,
  visibleProductsWhere,
} from '@/lib/product-visibility';
import { logFailure } from '@/lib/log-failure';

// The product of a favorite: its pictures come from the dictionary (the legacy column is omitted).
const productArgs = {
  omit: PRODUCT_OMIT,
  include: {
    category: {
      select: {
        id: true,
        name: true,
        nameEn: true,
        nameEs: true,
        emoji: true,
      },
    },
  },
} as const;

const variantSelect = {
  id: true,
  name: true,
  nameEn: true,
  nameEs: true,
  imageUrl: true,
  imageTextLocale: true,
  localizedImages: true,
  // Only for the mark `isOwn`; it leaves the route through `markVariant`.
  createdById: true,
} as const;

// GET /api/favorites - list the current user's favorite products and starred variants. A starred
// variant is a card of its own: it carries its parent product and a `variant`; a product favorite
// has `variant: null`. Both kinds come in one list, most used first.
export async function GET(request?: Request) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;
    const refusal = await guestRefusal(session, request);
    if (refusal) return refusal;
    const userId = session.user.id;

    const [products, variants] = await Promise.all([
      prisma.favorite.findMany({
        where: {
          userId: session.user.id,
          product: visibleProductsWhere({ userId: session.user.id }),
        },
        include: { product: productArgs },
      }),
      prisma.variantFavorite.findMany({
        where: {
          userId: session.user.id,
          variant: variantsOfVisibleProductsWhere({ userId: session.user.id }),
        },
        include: {
          variant: { select: { ...variantSelect, product: productArgs } },
        },
      }),
    ]);

    // The rows of the products and variants are read after the condition above, so they are asked again.
    const favorites = [
      ...products
        .filter(({ product }) => isVisibleProduct(product, userId))
        .map((favorite) => ({ ...favorite, variant: null })),
      ...variants
        .filter(
          ({ variant: { product, createdById } }) =>
            isVisibleProduct(product, userId) && (!createdById || createdById === userId)
        )
        .map(({ variant: { product, ...variant }, variantId: _variantId, ...favorite }) => ({
          ...favorite,
          productId: product.id,
          product,
          variant: markVariant(variant, userId),
        })),
    ].sort((a, b) => b.usageCount - a.usageCount);

    return NextResponse.json(favorites);
  } catch (error) {
    logFailure('Error fetching favorites:', error);
    return NextResponse.json(
      { error: await apiText(request, 'fetchFavoritesFailed') },
      { status: 500 }
    );
  }
}

const notFound = async (request: Request) =>
  NextResponse.json({ error: await apiText(request, 'productNotFound') }, { status: 404 });

class OutOfSight extends Error {}

/**
 * Writes a star only for what the person sees: `isVisible` is asked before the write and once more
 * after it, in its transaction, so a refusal takes the write back. Null is the refusal. The second
 * question takes no lock, so the order of locks is that of the write alone.
 */
async function writeStar<T>(
  isVisible: (db: Prisma.TransactionClient) => Promise<unknown>,
  write: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T | null> {
  if (!(await isVisible(prisma))) return null;
  try {
    return await prisma.$transaction(async (tx) => {
      const star = await write(tx);
      if (!(await isVisible(tx))) throw new OutOfSight();
      return star;
    });
  } catch (error) {
    // A row deleted since the first question fails the write itself, on its foreign key.
    if (error instanceof OutOfSight || !(await isVisible(prisma))) return null;
    throw error;
  }
}

// POST /api/favorites - add a product (`productId`) or a variant (`variantId`) to favorites.
export async function POST(request: Request) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;
    const refusal = await guestRefusal(session, request);
    if (refusal) return refusal;

    const { productId, variantId } = await request.json();

    if (variantId) {
      // The variant must be shared or the user's own, and belong to a product the user can see.
      const favorite = await writeStar(
        (db) =>
          db.productVariant.findFirst({
            where: {
              id: variantId,
              ...variantsOfVisibleProductsWhere({ userId: session.user.id }),
            },
            select: { id: true },
          }),
        (tx) =>
          tx.variantFavorite.upsert({
            where: { userId_variantId: { userId: session.user.id, variantId } },
            update: { usageCount: { increment: 1 } },
            create: { userId: session.user.id, variantId, usageCount: 1 },
            select: { id: true, usageCount: true, variant: { select: variantSelect } },
          })
      );
      if (!favorite) return await notFound(request);
      return NextResponse.json({
        ...favorite,
        variant: markVariant(favorite.variant, session.user.id),
      });
    }

    if (!productId) {
      return NextResponse.json(
        { error: await apiText(request, 'productIdRequired') },
        { status: 400 }
      );
    }

    // Reject products that no longer exist or are another user's private product.
    const favorite = await writeStar(
      (db) =>
        db.product.findFirst({
          where: { id: productId, ...visibleProductsWhere({ userId: session.user.id }) },
          select: { id: true },
        }),
      // Add the favorite or increment its usage counter.
      (tx) =>
        tx.favorite.upsert({
          where: { userId_productId: { userId: session.user.id, productId } },
          update: { usageCount: { increment: 1 } },
          create: { userId: session.user.id, productId, usageCount: 1 },
          include: { product: productArgs },
        })
    );
    if (!favorite) return await notFound(request);

    return NextResponse.json({ ...favorite, variant: null });
  } catch (error) {
    logFailure('Error adding to favorites:', error);
    return NextResponse.json(
      { error: await apiText(request, 'addFavoriteFailed') },
      { status: 500 }
    );
  }
}

// DELETE /api/favorites - remove a product (`?productId=`) or a variant (`?variantId=`).
export async function DELETE(request: Request) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;
    const refusal = await guestRefusal(session, request);
    if (refusal) return refusal;

    const { searchParams } = new URL(request.url);
    const productId = searchParams.get('productId');
    const variantId = searchParams.get('variantId');

    if (variantId) {
      // deleteMany: removing a star that is already gone is not an error.
      await prisma.variantFavorite.deleteMany({ where: { userId: session.user.id, variantId } });
      return NextResponse.json({ success: true });
    }

    if (!productId) {
      return NextResponse.json(
        { error: await apiText(request, 'productIdRequired') },
        { status: 400 }
      );
    }

    await prisma.favorite.delete({
      where: {
        userId_productId: {
          userId: session.user.id,
          productId,
        },
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    logFailure('Error removing from favorites:', error);
    return NextResponse.json(
      { error: await apiText(request, 'removeFavoriteFailed') },
      { status: 500 }
    );
  }
}
