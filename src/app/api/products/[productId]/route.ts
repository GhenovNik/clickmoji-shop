import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { currentPictureUrl } from '@/lib/http-url';
import { prisma } from '@/lib/prisma';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import { spanishEdit, validSpanishEdits } from '@/lib/spanish-edit';
import { requireAdmin } from '@/lib/auth-guards';
import { canonicalStoredImageKey } from '@/lib/services/stored-image-references';
import { OWNED_VARIANT_OMIT, PRODUCT_OMIT } from '@/lib/catalog-omit';
import { markVariants, SHARED_VARIANTS, visibleProductsWhere } from '@/lib/product-visibility';
import { getRequestLocale } from '@/lib/auth-security';
import { isMainImage, isMainImageVersion } from '@/lib/product-main-image-version';
import {
  lockSharedProduct,
  lockSharedVariants,
  productInUse,
  variantInUse,
} from '@/lib/services/admin-catalog';
import { namesPersonalPicture, withoutPersonalPicture } from '@/lib/personal-picture-path';
import {
  editsEnglish,
  legacyEnglishOf,
  localizedImagesForStorage,
  mergeLocalizedImages,
  pictureEditOf,
} from '@/lib/picture-storage';
import { logFailure } from '@/lib/log-failure';

// Replaced or deleted pictures are not removed from UploadThing here. Between checking that
// nothing shows a file and deleting it, another request could attach the same URL again, leaving
// a live product with a broken picture. A leftover file is cheap. `npm run db:files` removes
// leftovers, only with the app stopped; a protocol safe with writers running is AGE-1472.

class VariantInUse extends Error {}

const notFound = async (request: Request) =>
  NextResponse.json({ error: await apiText(request, 'productNotFound') }, { status: 404 });

const refusedAddress = async (request: Request) =>
  NextResponse.json({ error: await apiText(request, 'invalidImageUrl') }, { status: 400 });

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

    if (namesPersonalPicture(imageUrl, localizedImages)) return await refusedAddress(request);

    // One transaction: the picture languages, the mirror and the variants are saved together or
    // not at all. Check the main image version under the same row lock as the dictionary.
    const product = await prisma.$transaction(
      async (tx) => {
        if (!(await lockSharedProduct(tx, productId))) return 'not-found';
        let pictureData: Prisma.ProductUpdateInput = {};
        let mainImageData: Prisma.ProductUpdateInput = {};
        if (versionedImage || legacyImage || editsDictionary) {
          const stored = await tx.product.findUnique({
            where: { ...visibleProductsWhere({ userId: null }), id: productId },
            select: {
              localizedImages: true,
              updatedAt: true,
              imageUrl: true,
              imageTextLocale: true,
              isCustom: true,
            },
          });
          if (!stored) return 'not-found';
          const shownUrl = withoutPersonalPicture(stored.imageUrl) || null;
          const sentUrl = imageUrl === '' ? null : imageUrl;
          if (versionedImage) {
            if (
              stored.updatedAt.getTime() !== Date.parse(baseline.updatedAt) ||
              shownUrl !== baseline.imageUrl ||
              (stored.imageTextLocale || null) !== baseline.imageTextLocale ||
              stored.isCustom !== baseline.isCustom
            )
              return null;
            mainImageData = {
              isCustom,
              imageUrl: currentPictureUrl(imageUrl),
              imageTextLocale: imageUrl ? imageTextLocale || null : null,
              // A second editor with the same version must lose even in the same millisecond.
              updatedAt: new Date(Math.max(Date.now(), stored.updatedAt.getTime() + 1)),
            };
          } else if (legacyImage) {
            const changesImage =
              (imageUrl !== undefined && sentUrl !== shownUrl) ||
              (isCustom !== undefined && isCustom !== stored.isCustom);
            // A changed full snapshot is an image edit and needs a version. Address-only
            // clients can still change an unlabelled picture.
            if (changesImage && (legacySnapshot || stored.imageTextLocale)) return null;
            if (changesImage) {
              mainImageData = {
                ...(isCustom !== undefined && { isCustom }),
                ...(imageUrl !== undefined && { imageUrl: currentPictureUrl(imageUrl) }),
              };
            }
          }
          if (editsDictionary) {
            const pictures = mergeLocalizedImages(stored.localizedImages, pictureEdit);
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
          where: { ...visibleProductsWhere({ userId: null }), id: productId },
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
          await lockSharedVariants(tx, productId);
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

          // Throw, rather than returning a conflict: the product edit above must roll back too.
          if (unclaimed.size && (await variantInUse(tx, productId, [...unclaimed.keys()]))) {
            throw new VariantInUse();
          }
          for (const variant of unclaimed.values()) {
            await tx.productVariant.delete({
              where: { id: variant.id, productId, ...SHARED_VARIANTS },
            });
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
          where: { ...visibleProductsWhere({ userId: null }), id: productId },
          omit: PRODUCT_OMIT,
          include: {
            variants: { where: SHARED_VARIANTS, omit: OWNED_VARIANT_OMIT },
            category: true,
          },
        });

        return updatedWithRelations
          ? {
              ...updatedWithRelations,
              imageUrl: withoutPersonalPicture(updatedWithRelations.imageUrl),
              // Shared ones only, so none is the own one of the administrator either.
              variants: markVariants(updatedWithRelations.variants, null),
            }
          : { ...updatedProduct, imageUrl: withoutPersonalPicture(updatedProduct.imageUrl) };
      },
      { isolationLevel: 'ReadCommitted' }
    );

    if (product === 'not-found') return await notFound(request);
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
    if (error instanceof VariantInUse) {
      return NextResponse.json(
        { code: 'VARIANT_IN_USE', error: await apiText(request, 'variantInUse') },
        { status: 409 }
      );
    }
    logFailure('Error updating product:', error);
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

    const result = await prisma.$transaction(
      async (tx) => {
        if (!(await lockSharedProduct(tx, productId))) return 'not-found';
        await lockSharedVariants(tx, productId);
        if (await productInUse(tx, productId)) return 'in-use';
        await tx.product.delete({
          where: { ...visibleProductsWhere({ userId: null }), id: productId },
        });
        return 'deleted';
      },
      { isolationLevel: 'ReadCommitted' }
    );
    if (result === 'not-found') return await notFound(request);
    if (result === 'in-use') {
      return NextResponse.json(
        { code: 'PRODUCT_IN_USE', error: await apiText(request, 'productInUse') },
        { status: 409 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    logFailure('Error deleting product:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteProductFailed') },
      { status: 500 }
    );
  }
}
