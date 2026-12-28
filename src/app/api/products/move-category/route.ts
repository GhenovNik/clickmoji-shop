import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guards';
import { getRequestLocale } from '@/lib/auth-security';
import { localizedName } from '@/lib/catalog-name';
import { visibleProductsWhere } from '@/lib/product-visibility';
import { logFailure } from '@/lib/log-failure';

class MissingProduct extends Error {}

export async function POST(request: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const body = await request.json();
    const { productIds, newCategoryId } = body;

    if (!productIds || !Array.isArray(productIds) || productIds.length === 0) {
      return NextResponse.json(
        { error: await apiText(request, 'productIdsRequired') },
        { status: 400 }
      );
    }

    if (!newCategoryId) {
      return NextResponse.json(
        { error: await apiText(request, 'newCategoryIdRequired') },
        { status: 400 }
      );
    }

    // Reject moves to categories that no longer exist.
    const targetCategory = await prisma.category.findUnique({
      where: { id: newCategoryId },
    });

    if (!targetCategory) {
      return NextResponse.json(
        { error: await apiText(request, 'targetCategoryNotFound') },
        { status: 404 }
      );
    }

    // Roll back the whole selection if even one id is absent from the shared catalogue.
    const ids = [...new Set<string>(productIds)];
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.product.updateMany({
        where: { id: { in: ids }, ...visibleProductsWhere({ userId: null }) },
        data: { categoryId: newCategoryId },
      });
      if (updated.count !== ids.length) throw new MissingProduct();
      return updated;
    });

    return NextResponse.json({
      success: true,
      movedCount: result.count,
      // The category name is read in the interface language, like the bulk-import report.
      targetCategory: localizedName(targetCategory, getRequestLocale(request)),
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
      return NextResponse.json(
        { error: await apiText(request, 'targetCategoryNotFound') },
        { status: 404 }
      );
    }
    if (error instanceof MissingProduct) {
      return NextResponse.json(
        { error: await apiText(request, 'productNotFound') },
        { status: 404 }
      );
    }
    logFailure('Error moving products to new category:', error);
    return NextResponse.json(
      { error: await apiText(request, 'moveProductsFailed') },
      { status: 500 }
    );
  }
}
