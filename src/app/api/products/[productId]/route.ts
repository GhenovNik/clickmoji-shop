import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import { spanishEdit, validSpanishEdits } from '@/lib/spanish-edit';
import { requireAdmin } from '@/lib/auth-guards';
import { canonicalStoredImageKey } from '@/lib/services/stored-image-references';
import { OWNED_VARIANT_OMIT, PRODUCT_OMIT } from '@/lib/catalog-omit';
import { markVariants, SHARED_VARIANTS } from '@/lib/product-visibility';
import { getRequestLocale } from '@/lib/auth-security';
import { isMainImage, isMainImageVersion } from '@/lib/product-main-image-version';
import {
  editsEnglish,
  legacyEnglishOf,
  localizedImagesForStorage,
  mergeLocalizedImages,
  pictureEditOf,
} from '@/lib/picture-storage';

// Replaced or deleted pictures are not removed from UploadThing here. Between checking that
// nothing shows a file and deleting it, another request could attach the same URL again, leaving
// a live product with a broken picture. A leftover file is cheap. `npm run db:files` removes
// leftovers, only with the app stopped; a protocol safe with writers running is AGE-1472.

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ productId: string }> }
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const { productId } = await params;
    const body = await request.json();
    const {
      name,
      nameEn,
      categoryId,
      isCustom,
      imageUrl,
      imageTextLocale,
      mainImageBaseline: baseline,
      localizedImages,
      variants,
    } = body;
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
    const versionedImage = baseline !== undefined;
    const ru = getRequestLocale(request) === 'ru';
    if (versionedImage && (!isMainImageVersion(baseline) || !isMainImage(body))) {
      return NextResponse.json(
        {
          error: ru
            ? 'Неверные данные или версия основной картинки.'
            : 'Invalid main image or image version.',
        },
        { status: 400 }
      );
    }
    // Old forms send a copy of the label even when only the name changes.
    const legacySnapshot = !versionedImage && imageTextLocale !== undefined;
    const legacyImage = !versionedImage && (imageUrl !== undefined || isCustom !== undefined);

    // `localizedImages` is an edit of the languages the admin touched (see `PictureEdit`), not the
    // whole dictionary. A body without a readable edit leaves every picture language alone.
    const pictureEdit = pictureEditOf(localizedImages);
    const editsDictionary = pictureEdit !== null && Object.keys(pictureEdit).length > 0;

    // One transaction: the picture languages, the mirror and the variants are saved together or
    // not at all. Check the main image version under the same row lock as the dictionary.
    const product = await prisma.$transaction(async (tx) => {
      let pictureData: Prisma.ProductUpdateInput = {};
      let mainImageData: Prisma.ProductUpdateInput = {};
      if (versionedImage || legacyImage || editsDictionary || Array.isArray(variants)) {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
        const stored = await tx.product.findUnique({
          where: { id: productId, familyId: null },
          select: {
            localizedImages: true,
            updatedAt: true,
            imageUrl: true,
            imageTextLocale: true,
            isCustom: true,
          },
        });
        if (versionedImage) {
          if (
            !stored ||
            stored.updatedAt.getTime() !== Date.parse(baseline.updatedAt) ||
            (stored.imageUrl || null) !== baseline.imageUrl ||
            (stored.imageTextLocale || null) !== baseline.imageTextLocale ||
            stored.isCustom !== baseline.isCustom
          )
            return null;
          mainImageData = {
            isCustom,
            imageUrl,
            imageTextLocale: imageUrl ? imageTextLocale || null : null,
            // A second editor with the same version must lose even in the same millisecond.
            updatedAt: new Date(Math.max(Date.now(), stored.updatedAt.getTime() + 1)),
          };
        } else if (legacyImage) {
          const changesImage =
            (imageUrl !== undefined &&
              (imageUrl === '' ? null : imageUrl) !== (stored?.imageUrl || null)) ||
            (isCustom !== undefined && isCustom !== stored?.isCustom);
          // A changed full snapshot is an image edit and needs a version. Address-only
          // clients can still change an unlabelled picture.
          if (changesImage && (legacySnapshot || stored?.imageTextLocale)) return null;
          if (changesImage) {
            mainImageData = {
              ...(isCustom !== undefined && { isCustom }),
              ...(imageUrl !== undefined && { imageUrl }),
            };
          }
        }
        if (editsDictionary) {
          const pictures = mergeLocalizedImages(stored?.localizedImages, pictureEdit);
          pictureData = {
            localizedImages: localizedImagesForStorage(pictures),
            // The rollback mirror follows an English edit only. An untouched legacy English
            // address may still exist before the dictionary backfill.
            ...(editsEnglish(pictureEdit) && { imageUrlEn: legacyEnglishOf(pictures) }),
          };
        }
      }
      const savesImage =
        [mainImageData.imageUrl, ...Object.values(pictureEdit ?? {})].some(
          (url) => typeof url === 'string' && canonicalStoredImageKey(url)
        ) && isCustom !== false;
      const updatedProduct = await tx.product.update({
        // A product of a family is no catalogue product: here it is as absent as an unknown id.
        where: { id: productId, familyId: null },
        omit: PRODUCT_OMIT,
        data: {
          ...(name && { name }),
          ...(nameEn && { nameEn }),
          ...spanishEdit(body.nameEs),
          ...(categoryId && { categoryId }),
          ...mainImageData,
          ...pictureData,
          ...(savesImage && { emojiPending: false }),
        },
      });

      // The form edits the shared variants. An own variant of anybody, the administrator included,
      // is no part of it: a sent id or name never reaches one, and none is removed as "not sent".
      if (Array.isArray(variants)) {
        const existingVariants = await tx.productVariant.findMany({
          where: { productId, ...SHARED_VARIANTS },
          select: { id: true, name: true, nameEn: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });

        const incoming = variants
          .filter((variant) => variant?.name && variant?.nameEn)
          .map((variant) => ({
            id: variant.id as string | undefined,
            name: variant.name as string,
            nameEn: variant.nameEn as string,
            ...spanishEdit(variant.nameEs),
          }));

        // The form sends a new variant without an id, so a repeated save names a row that is
        // already stored only by its names. Rows named by id are taken first; then each variant
        // without an id takes one free row with the same names. Removing a variant and adding one
        // with the same names in one save sends the same body, so by rule the stored variant stays
        // with its id, picture and favorites. To replace it, the removal is saved first.
        const unclaimed = new Map(existingVariants.map((variant) => [variant.id, variant]));
        for (const variant of incoming) {
          if (variant.id) unclaimed.delete(variant.id);
        }
        const toSave = incoming.flatMap((variant) => {
          if (variant.id) return [variant];
          const stored = [...unclaimed.values()].find(
            ({ name, nameEn }) => name === variant.name && nameEn === variant.nameEn
          );
          if (!stored) return [variant];
          unclaimed.delete(stored.id);
          // A matched row already holds both names; only a sent Spanish name is left to write.
          return variant.nameEs === undefined ? [] : [{ ...variant, id: stored.id }];
        });

        for (const variant of unclaimed.values()) {
          const usedCount = await tx.item.count({ where: { variantId: variant.id } });
          if (usedCount === 0) {
            await tx.productVariant.delete({ where: { id: variant.id } });
          }
        }

        for (const variant of toSave) {
          if (variant.id) {
            await tx.productVariant.updateMany({
              where: { id: variant.id, productId, ...SHARED_VARIANTS },
              data: {
                name: variant.name,
                nameEn: variant.nameEn,
                ...(variant.nameEs !== undefined && { nameEs: variant.nameEs }),
              },
            });
          } else {
            await tx.productVariant.create({
              data: {
                name: variant.name,
                nameEn: variant.nameEn,
                nameEs: variant.nameEs,
                emoji: '',
                productId,
              },
            });
          }
        }
      }

      const updatedWithRelations = await tx.product.findUnique({
        where: { id: productId, familyId: null },
        omit: PRODUCT_OMIT,
        include: {
          variants: { where: SHARED_VARIANTS, omit: OWNED_VARIANT_OMIT },
          category: true,
        },
      });

      return updatedWithRelations
        ? {
            ...updatedWithRelations,
            // Shared ones only, so none is the own one of the administrator either.
            variants: markVariants(updatedWithRelations.variants, null),
          }
        : updatedProduct;
    });

    if (product === null) {
      return NextResponse.json(
        {
          code: 'MAIN_IMAGE_CONFLICT',
          error: ru
            ? 'Товар или его картинка изменились. Обновите форму и повторите правку картинки.'
            : 'The product or its image changed. Reload the form and try editing the image again.',
        },
        { status: 409 }
      );
    }
    return NextResponse.json(product);
  } catch (error) {
    console.error('Error updating product:', error);
    return NextResponse.json(
      { error: await apiText(request, 'updateProductFailed') },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ productId: string }> }
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const { productId } = await params;

    await prisma.product.delete({
      where: { id: productId, familyId: null },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error deleting product:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteProductFailed') },
      { status: 500 }
    );
  }
}
