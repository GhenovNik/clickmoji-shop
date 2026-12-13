import type { PrismaClient } from '@prisma/client';
import { productPictureChoices, TEXT_LOCALE_NONE, type ProductPicture } from '../product-image';
import { IMAGE_LANGUAGES } from '../image-languages';

type ReportProduct = ProductPicture & {
  id: string;
  name: string;
  nameEn: string;
  isCustom: boolean;
  updatedAt: Date;
};
type GapReason = 'foreign-text' | 'missing-image' | 'unlabelled';
export type MainImageLabel = 'none' | 'ru' | 'en';
export const MAIN_IMAGE_LABELS: readonly MainImageLabel[] = [TEXT_LOCALE_NONE, 'ru', 'en'];

export function imageLocaleReport(products: ReportProduct[]) {
  const rows: Array<{ language: string; id: string; name: string; reason: GapReason }> = [];
  const totals = IMAGE_LANGUAGES.map((language) => {
    const counts: Record<GapReason, number> = {
      'foreign-text': 0,
      'missing-image': 0,
      unlabelled: 0,
    };
    for (const product of products) {
      const choice = product.isCustom ? productPictureChoices(product, language)[0] : undefined;
      let reason: GapReason;
      if (!choice) reason = 'missing-image';
      else if (!choice.textLocale) reason = 'unlabelled';
      else if (choice.textLocale !== language && choice.textLocale !== TEXT_LOCALE_NONE) {
        reason = 'foreign-text';
      } else continue;

      counts[reason]++;
      rows.push({ language, id: product.id, name: product.name, reason });
    }
    return { language, ...counts };
  });

  return {
    totals,
    rows,
    unlabelled: products.flatMap(
      ({ id, name, nameEn, isCustom, imageUrl, imageTextLocale, updatedAt }) =>
        isCustom && imageUrl?.trim() && !imageTextLocale
          ? [{ id, name, nameEn, imageUrl, version: updatedAt.toISOString() }]
          : []
    ),
  };
}

export async function readImageLocaleReport(db: PrismaClient) {
  const products = await db.product.findMany({
    where: { isGlobal: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      name: true,
      nameEn: true,
      isCustom: true,
      imageUrl: true,
      imageTextLocale: true,
      localizedImages: true,
      updatedAt: true,
    },
  });
  return imageLocaleReport(products);
}

export function labelMainImage(
  db: PrismaClient,
  id: string,
  imageUrl: string,
  updatedAt: Date,
  label: MainImageLabel
) {
  return db.product.updateMany({
    where: {
      id,
      isGlobal: true,
      isCustom: true,
      imageUrl,
      updatedAt,
      OR: [{ imageTextLocale: null }, { imageTextLocale: '' }],
    },
    data: { imageTextLocale: label },
  });
}
