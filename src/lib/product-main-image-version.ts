type MainImage = {
  imageUrl: string | null;
  imageTextLocale: string | null;
  isCustom: boolean;
};

export type MainImageVersion = MainImage & { updatedAt: string };

export function isMainImage(value: unknown): value is MainImage {
  if (!value || typeof value !== 'object') return false;
  const { imageUrl, imageTextLocale, isCustom } = value as Partial<MainImage>;
  return (
    (imageUrl === null || typeof imageUrl === 'string') &&
    (imageTextLocale === null || typeof imageTextLocale === 'string') &&
    typeof isCustom === 'boolean'
  );
}

export function isMainImageVersion(value: unknown): value is MainImageVersion {
  if (!isMainImage(value) || !('updatedAt' in value)) return false;
  return typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt));
}
