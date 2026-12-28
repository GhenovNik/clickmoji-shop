import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { currentPictureUrl } from '@/lib/http-url';
import { prisma } from '@/lib/prisma';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import { spanishEdit, validSpanishEdits } from '@/lib/spanish-edit';
import { requireAdmin } from '@/lib/auth-guards';
import { OWNED_VARIANT_OMIT, PRODUCT_OMIT } from '@/lib/catalog-omit';
import { auth } from '@/lib/auth';
import { markVariants, visibleProductsWhere, visibleVariantsWhere } from '@/lib/product-visibility';
import { getRequestLocale } from '@/lib/auth-security';
import { sortByDisplayedName } from '@/lib/catalog-sort';
import { namesPersonalPicture } from '@/lib/personal-picture-path';
import {
  legacyEnglishOf,
  localizedImagesForStorage,
  mergeLocalizedImages,
} from '@/lib/picture-storage';
import { logFailure } from '@/lib/log-failure';

export async function GET(request: Request) {
  try {
    const session = await auth();
    const { searchParams } = new URL(request.url);
    const categoryId = searchParams.get('categoryId');

    const userId = session?.user?.id;
    const accessFilter = visibleProductsWhere({ userId: session?.user?.id });
    const variants = { where: visibleVariantsWhere({ userId }), omit: OWNED_VARIANT_OMIT };
    const marked = <T extends { variants: Parameters<typeof markVariants>[0] }>(products: T[]) =>
      products.map((product) => ({ ...product, variants: markVariants(product.variants, userId) }));
    const locale = getRequestLocale(request);

    if (!categoryId) {
      // Return the full visible catalog when no category is selected.
      const products = await prisma.product.findMany({
        where: accessFilter,
        omit: PRODUCT_OMIT,
        include: {
          variants,
          category: {
            select: {
              id: true,
              name: true,
              nameEn: true,
              nameEs: true,
              emoji: true,
              isCustom: true,
              imageUrl: true,
            },
          },
        },
        orderBy: {
          name: 'asc',
        },
      });
      return NextResponse.json(marked(sortByDisplayedName(products, locale)));
    }

    const products = await prisma.product.findMany({
      where: {
        categoryId,
        ...accessFilter,
      },
      omit: PRODUCT_OMIT,
      include: {
        variants,
        category: {
          select: {
            id: true,
            name: true,
            nameEn: true,
            nameEs: true,
            emoji: true,
            isCustom: true,
            imageUrl: true,
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });

    return NextResponse.json(marked(sortByDisplayedName(products, locale)));
  } catch (error) {
    logFailure('Error fetching products:', error);
    return NextResponse.json(
      { error: await apiText(request, 'fetchProductsFailed') },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const body = await request.json();
    const {
      name,
      nameEn,
      categoryId,
      isCustom,
      imageUrl,
      imageTextLocale,
      localizedImages,
      variants,
    } = body;

    if (!name || !nameEn || !categoryId) {
      return NextResponse.json(
        { error: await apiText(request, 'productFieldsRequired') },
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

    if (namesPersonalPicture(imageUrl, localizedImages)) {
      return NextResponse.json(
        { error: await apiText(request, 'invalidImageUrl') },
        { status: 400 }
      );
    }

    // A new product has no stored dictionary: only the listed picture languages are accepted.
    const pictures = mergeLocalizedImages(null, localizedImages);
    const product = await prisma.product.create({
      data: {
        name,
        nameEn,
        ...spanishEdit(body.nameEs),
        emoji: '',
        categoryId,
        isCustom: isCustom || false,
        imageUrl: currentPictureUrl(imageUrl) || null,
        imageTextLocale: imageTextLocale || null,
        localizedImages: localizedImagesForStorage(pictures),
        imageUrlEn: legacyEnglishOf(pictures),
        variants: Array.isArray(variants)
          ? {
              create: variants
                .filter((variant) => variant?.name && variant?.nameEn)
                .map((variant) => ({
                  name: variant.name,
                  nameEn: variant.nameEn,
                  ...spanishEdit(variant.nameEs),
                  emoji: '',
                })),
            }
          : undefined,
      },
      omit: PRODUCT_OMIT,
      include: {
        variants: { omit: OWNED_VARIANT_OMIT },
        category: true,
      },
    });

    return NextResponse.json({
      ...product,
      variants: markVariants(product.variants, guard.session.user.id),
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
      return NextResponse.json(
        { error: await apiText(request, 'targetCategoryNotFound') },
        { status: 404 }
      );
    }
    logFailure('Error creating product:', error);
    return NextResponse.json(
      { error: await apiText(request, 'createProductFailed') },
      { status: 500 }
    );
  }
}
