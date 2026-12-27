import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { currentPictureUrl } from '@/lib/http-url';
import { prisma } from '@/lib/prisma';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import { spanishEdit, validSpanishEdits } from '@/lib/spanish-edit';
import { requireAdmin } from '@/lib/auth-guards';
import { lockCategoryOrder, swapCategoryPosition } from '@/lib/services/category-order';
import { logFailure } from '@/lib/log-failure';
import { isPersonalPicturePath } from '@/lib/personal-picture-path';

// Replaced or deleted pictures are not removed from UploadThing here: between checking that
// nothing shows a file and deleting it, another request could attach the same URL again. A
// leftover file is cheap. `npm run db:files` removes leftovers, only with the app stopped; a
// protocol safe with writers running is AGE-1472.

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ categoryId: string }> }
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const { categoryId } = await params;
    const body = await request.json();
    const { name, nameEn, emoji, order, isCustom, imageUrl } = body;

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

    // One transaction: a failed save (a taken name) leaves every category where it was.
    const category = await prisma.$transaction(async (tx) => {
      if (order !== undefined) {
        await lockCategoryOrder(tx);
        await swapCategoryPosition(tx, categoryId, order);
      }

      return tx.category.update({
        where: { id: categoryId },
        data: {
          ...(name && { name }),
          ...(nameEn && { nameEn }),
          ...spanishEdit(body.nameEs),
          ...(emoji && { emoji }),
          ...(order !== undefined && { order }),
          ...(isCustom !== undefined && { isCustom }),
          ...(imageUrl !== undefined && { imageUrl: currentPictureUrl(imageUrl) }),
        },
      });
    });

    return NextResponse.json(category);
  } catch (error) {
    logFailure('Error updating category:', error);
    return NextResponse.json(
      { error: await apiText(request, 'updateCategoryFailed') },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ categoryId: string }> }
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const { categoryId } = await params;

    // Delete category from database (cascade will delete products)
    try {
      await prisma.category.delete({
        where: { id: categoryId },
      });
    } catch (error) {
      // The database refuses the whole deletion when it would take a product of a family with it.
      // The reason is looked up after the refusal, so a product that appears meanwhile is seen too.
      const usedByFamily = await prisma.product.count({
        where: { categoryId, familyId: { not: null } },
      });
      if (usedByFamily === 0) throw error;
      return NextResponse.json(
        { code: 'CATEGORY_IN_USE', error: await apiText(request, 'categoryInUse') },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logFailure('Error deleting category:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteCategoryFailed') },
      { status: 500 }
    );
  }
}
