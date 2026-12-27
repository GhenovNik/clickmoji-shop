import type { Locale } from '@/i18n/config';
import { localizedName } from '@/lib/catalog-name';
import type { OwnProduct } from '@/lib/own-product-schema';
import { personalPicturePath } from '@/lib/personal-picture-path';

// A person's own product (AGE-2090) as the server answers it and the screen shows it, and the rules
// that both sides have to agree on. Safe for the browser: no database here.

/** What the answers carry; its fields are those of the schema in `own-product-schema.ts`. */
export type { OwnProduct };

const isEmptyDictionary = (value: unknown) =>
  value === null ||
  (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);

/** No picture field that a person could see holds anything (FR-7); one empty `imageUrl` is not enough. */
export const hasNoVisiblePicture = (picture: {
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages?: unknown;
  isCustom: boolean;
}) =>
  !picture.imageUrl &&
  !picture.imageTextLocale &&
  !picture.isCustom &&
  isEmptyDictionary(picture.localizedImages);

/** The name as the server stores it: composed, single spaces, no space at the ends. */
export const normalizeProductName = (typed: string) =>
  typed.normalize('NFC').replace(/\s+/g, ' ').trim();

/** A name is one in all languages; an empty Spanish name already shows it (AGE-2090, FR-6). */
export const nameIsAlready = (
  product: Pick<OwnProduct, 'name' | 'nameEn' | 'nameEs'>,
  name: string
) =>
  product.name === name &&
  product.nameEn === name &&
  (product.nameEs === name || product.nameEs === null);

export const shownName = (
  product: Pick<OwnProduct, 'name' | 'nameEn' | 'nameEs'>,
  locale: string
) => localizedName(product, locale as Locale);

/**
 * What one press of «Save», «Remove the picture» or «Put the picture» sends, besides the version.
 * A `pictureToken` comes alone.
 */
export type OwnProductChange = {
  name?: string;
  categoryId?: string;
  removeImage?: true;
  pictureToken?: string;
};

/** Whether the product already has every value that was sent. */
export const hasEveryValue = (
  product: OwnProduct,
  { name, categoryId, removeImage, pictureToken }: OwnProductChange
) =>
  (name === undefined || nameIsAlready(product, name)) &&
  (categoryId === undefined || product.categoryId === categoryId) &&
  (!removeImage || !product.hasPicture) &&
  (pictureToken === undefined || product.imageUrl === personalPicturePath(pictureToken));

/** What a read of the list told after a write whose outcome is not known (FR-16). */
export type OwnProductsRead =
  { status: 'read'; accountId: string; products: OwnProduct[] } | { status: 'unknown' };

export type Reconciliation =
  /** The read failed or showed a former version: nobody knows, the person may look again. */
  | { kind: 'unknown' }
  | { kind: 'other-account'; accountId: string; products: OwnProduct[] }
  /** The product is not there. For a deletion this is its success. */
  | { kind: 'gone'; products: OwnProduct[] }
  | { kind: 'saved'; product: OwnProduct; products: OwnProduct[] }
  /** Nothing has changed: the same press may go again, when the person makes it. */
  | { kind: 'not-saved'; product: OwnProduct; products: OwnProduct[] }
  /** Somebody else has changed it: both values are shown. */
  | { kind: 'conflict'; product: OwnProduct; products: OwnProduct[] };

/** The own products of one account, as the list holds them. */
export type OwnProductList = { accountId: string; products: OwnProduct[] };

/** FR-16: a version before the known one proves nothing and replaces nothing. */
export const isFormer = (version: string, known: string) => Date.parse(version) < Date.parse(known);

export const newestVersion = (version: string, other: string = version) =>
  isFormer(version, other) ? other : version;

/** A read of the list, where no product goes back behind the version that is shown. */
export function keepNewest(
  shown: OwnProductList | undefined,
  read: OwnProductList
): OwnProductList {
  if (shown?.accountId !== read.accountId) return read;
  const known = new Map(shown.products.map((one) => [one.id, one]));
  const products = read.products.map((one) => {
    const before = known.get(one.id);
    return before && isFormer(one.updatedAt, before.updatedAt) ? before : one;
  });
  return { accountId: read.accountId, products };
}

/**
 * The one table of FR-16, for a change, for the removal of a picture and for a deletion. `sent` is
 * what the write tried to change, with the version it named; a deletion sends nothing. `known` is
 * the newest version the person has seen: a product of an earlier one is no present one.
 */
export function reconcile(
  read: OwnProductsRead,
  accountId: string,
  productId: string,
  sent: { change: OwnProductChange; updatedAt: string } | null,
  known = sent?.updatedAt
): Reconciliation {
  if (read.status !== 'read') return { kind: 'unknown' };
  const { products } = read;
  if (read.accountId !== accountId) {
    return { kind: 'other-account', accountId: read.accountId, products };
  }
  const product = products.find((one) => one.id === productId);
  if (!product) return { kind: 'gone', products };
  if (known && isFormer(product.updatedAt, known)) return { kind: 'unknown' };
  // A deletion that left the product there has not happened, whatever its version is now.
  if (!sent) return { kind: 'not-saved', product, products };
  if (hasEveryValue(product, sent.change)) return { kind: 'saved', product, products };
  if (product.updatedAt === sent.updatedAt) return { kind: 'not-saved', product, products };
  return { kind: 'conflict', product, products };
}
