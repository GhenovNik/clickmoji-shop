import type { Prisma } from '@prisma/client';
import { SHARED_VARIANTS } from '../product-visibility';
import { productPictureUrls, type ProductPicture } from '../product-image';

export type CatalogPicture = ProductPicture & {
  kind: 'product' | 'variant';
  id: string;
  name: string;
  localizedImages: Prisma.JsonValue;
  imageUrlEn: string | null;
};

const CATALOG_PICTURE = {
  id: true,
  name: true,
  imageUrl: true,
  imageUrlEn: true,
  imageTextLocale: true,
  localizedImages: true,
} as const;

export async function readImageLocaleCatalog(
  tx: Prisma.TransactionClient
): Promise<CatalogPicture[]> {
  const products = await tx.product.findMany({
    where: { familyId: null },
    select: CATALOG_PICTURE,
    orderBy: { id: 'asc' },
  });
  const variants = await tx.productVariant.findMany({
    where: { product: { familyId: null }, ...SHARED_VARIANTS },
    select: CATALOG_PICTURE,
    orderBy: { id: 'asc' },
  });
  return [
    ...products.map((product) => ({ ...product, kind: 'product' as const })),
    ...variants.map((variant) => ({ ...variant, kind: 'variant' as const })),
  ];
}

export const LIBRARY_PICTURE = {
  id: true,
  imageUrl: true,
  locale: true,
  groupKey: true,
  sourceRef: true,
  source: true,
  name: true,
  nameEn: true,
  tags: true,
} as const;

type GroupAddress = { imageUrl: string; groupKey: string | null };

export function imageLocaleMembership(addresses: GroupAddress[]) {
  // The library has unique URLs. The proposed new address during import is included after
  // verifying its ownership, while the existing row still provides the previous address.
  const byUrl = new Map(addresses.map((address) => [address.imageUrl, address.groupKey]));
  return (picture: ProductPicture) => {
    const groups = new Set<string>();
    const unconfirmed: string[] = [];
    for (const address of productPictureUrls(picture)) {
      const group = byUrl.get(address);
      if (group?.trim()) groups.add(group);
      else if (byUrl.has(address)) unconfirmed.push(address);
    }
    return { groups: [...groups].sort(), unconfirmed };
  };
}
