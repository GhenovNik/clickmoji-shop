import { Prisma, type PrismaClient } from '@prisma/client';

// Every picture URL the database still points at, from one place for every cleanup command:
// the main picture and every dictionary entry (whatever its language) of a product, of a variant
// and of a history snapshot (a snapshot outlives its product and still shows its file), a category
// picture whatever its isCustom flag says (the stored URL may be shown again), and every library
// picture. A file key is the last path segment of an UploadThing URL.
//
// Nothing here reads the legacy English column (AGE-1667 Ya6 drops it). A cleanup command that must
// still honour a row written before the dictionary was filled passes its own reader as
// `extraReferences` (see scripts/lib/legacy-picture-references.ts).

export function storedFileKey(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const segment = new URL(url).pathname.split('/').pop();
    return (
      segment?.replace(/%([0-9a-f]{2})/gi, (encoded, hex: string) => {
        const character = String.fromCharCode(Number.parseInt(hex, 16));
        return /^[A-Za-z0-9._~-]$/.test(character) ? character : encoded;
      }) || null
    );
  } catch {
    return null;
  }
}

// The text a browser or CDN may resolve a URL to. Must stay identical to stored_image_url_text()
// in the guard migration: both sides then find a file key wherever a URL spells it.
export function storedImageUrlText(url: string): string {
  return url.replace(/[\t\n\r]/g, '').replace(/%([0-9A-Fa-f]{2})/g, (encoded, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return code >= 33 && code <= 126 ? String.fromCharCode(code) : encoded;
  });
}

// Every filled string of a picture dictionary, read as the guard trigger reads it: each own
// property, whatever its name. localizedImagesOf() copies the entries into a plain object, and that
// drops a `__proto__` entry, so the claim would miss a file the trigger still protects.
export function storedPictureUrls(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw).flatMap(([, value]) =>
    typeof value === 'string' && value.length > 0 ? [value] : []
  );
}

// Only keys of this shape can be claimed: a deleted key must not be a path fragment or a dot segment.
export function isDeletableStoredFileKey(key: string): boolean {
  return /^(?=.*[A-Za-z0-9])[A-Za-z0-9._~-]+$/.test(key);
}

type ReferenceReader = Pick<
  PrismaClient,
  'product' | 'productVariant' | 'listHistoryItem' | 'category' | 'emojiLibraryItem'
>;

// URLs the caller knows about besides the ones above. A failed read must throw: the cleanup stops
// instead of deleting a file it could not prove unused.
export type ExtraReferences = (
  prisma: ReferenceReader
) => Promise<Array<string | null | undefined>>;

export async function collectReferencedFileKeys(
  prisma: ReferenceReader,
  extraReferences?: ExtraReferences
) {
  const [products, variants, history, categories, libraryItems] = await Promise.all([
    prisma.product.findMany({
      where: {
        OR: [{ imageUrl: { not: null } }, { localizedImages: { not: Prisma.DbNull } }],
      },
      select: { imageUrl: true, localizedImages: true },
    }),
    prisma.productVariant.findMany({
      where: {
        OR: [{ imageUrl: { not: null } }, { localizedImages: { not: Prisma.DbNull } }],
      },
      select: { imageUrl: true, localizedImages: true },
    }),
    prisma.listHistoryItem.findMany({
      where: {
        OR: [{ productImageUrl: { not: null } }, { localizedImages: { not: Prisma.DbNull } }],
      },
      select: { productImageUrl: true, localizedImages: true },
    }),
    prisma.category.findMany({
      where: { imageUrl: { not: null } },
      select: { imageUrl: true },
    }),
    prisma.emojiLibraryItem.findMany({ select: { imageUrl: true } }),
  ]);

  const extra = extraReferences ? await extraReferences(prisma) : [];

  const urls = [
    ...products.flatMap((product) => [
      product.imageUrl,
      ...storedPictureUrls(product.localizedImages),
    ]),
    ...variants.flatMap((variant) => [
      variant.imageUrl,
      ...storedPictureUrls(variant.localizedImages),
    ]),
    ...history.flatMap((item) => [
      item.productImageUrl,
      ...storedPictureUrls(item.localizedImages),
    ]),
    ...extra,
    ...categories.map((category) => category.imageUrl),
    ...libraryItems.map((item) => item.imageUrl),
  ];
  const keys = new Set(urls.map(storedFileKey).filter((key): key is string => Boolean(key)));
  // A file is referenced when its key appears anywhere in a reference's text, whatever the URL's
  // scheme, host, dot segments or escapes. Matching the same way as the guard trigger means the
  // claim never frees a file that some URL spelling still names.
  const haystack = urls
    .filter((url): url is string => typeof url === 'string' && url.length > 0)
    .map(storedImageUrlText)
    .join('\n');

  return {
    keys,
    referencesFile: (key: string) => haystack.includes(key),
    counts: {
      products: products.length,
      variants: variants.length,
      history: history.length,
      categories: categories.length,
      library: libraryItems.length,
    },
  };
}
