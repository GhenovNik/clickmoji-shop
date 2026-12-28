import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { currentPictureUrl } from '@/lib/http-url';
import { prisma } from '@/lib/prisma';
import { visibleProductsWhere } from '@/lib/product-visibility';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import { spanishEdit, validSpanishEdits } from '@/lib/spanish-edit';
import { requireAdmin } from '@/lib/auth-guards';
import { freeCategoryPosition, lockCategoryOrder } from '@/lib/services/category-order';
import { logFailure } from '@/lib/log-failure';
import { isPersonalPicturePath } from '@/lib/personal-picture-path';

export async function GET(request?: Request) {
  try {
    const categories = await prisma.category.findMany({
      orderBy: {
        order: 'asc',
      },
      include: {
        _count: {
          select: {
            products: { where: visibleProductsWhere({ userId: null }) },
          },
        },
      },
    });

    return NextResponse.json(categories);
  } catch (error) {
    logFailure('Error fetching categories:', error);
    return NextResponse.json(
      { error: await apiText(request, 'fetchCategoriesFailed') },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const body = await request.json();
    const { name, nameEn, emoji, order, isCustom, imageUrl } = body;

    if (!name || !nameEn || order === undefined) {
      return NextResponse.json(
        { error: await apiText(request, 'categoryFieldsRequired') },
        { status: 400 }
      );
    }

    // Either emoji or imageUrl must be provided
    if (!emoji && !imageUrl) {
      return NextResponse.json(
        { error: await apiText(request, 'categoryImageRequired') },
        { status: 400 }
      );
    }

    if (!validSpanishEdits(body)) {
      return NextResponse.json(
        {
          error: await apiText(request, 'spanishName', {
            max: AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH,
          }),
        },
        { status: 400 }
      );
    }

    if (isPersonalPicturePath(imageUrl)) {
      return NextResponse.json(
        { error: await apiText(request, 'invalidImageUrl') },
        { status: 400 }
      );
    }

    // Shift existing positions and create the category atomically.
    const category = await prisma.$transaction(async (tx) => {
      await lockCategoryOrder(tx);
      await freeCategoryPosition(tx, order);

      // Create the category at its final position.
      return await tx.category.create({
        data: {
          name,
          nameEn,
          ...spanishEdit(body.nameEs),
          emoji,
          order,
          isCustom: isCustom || false,
          imageUrl: currentPictureUrl(imageUrl) || null,
        },
      });
    });

    return NextResponse.json(category);
  } catch (error) {
    logFailure('Error creating category:', error);
    return NextResponse.json(
      { error: await apiText(request, 'createCategoryFailed') },
      { status: 500 }
    );
  }
}
