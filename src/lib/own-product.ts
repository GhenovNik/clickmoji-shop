import type { Locale } from '@/i18n/config';
import { localizedName } from '@/lib/catalog-name';

// A person's own product (AGE-2090) as the server answers it and the screen shows it, and the rules
// that both sides have to agree on. Safe for the browser: no database here.

export type OwnProduct = {
  id: string;
  name: string;
  nameEn: string;
  /** The stored Spanish name, not the resolved one. */
  nameEs: string | null;
  categoryId: string;
  category: { id: string; name: string; nameEn: string; nameEs: string | null };
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: unknown;
  isCustom: boolean;
  /** False only when the picture is cleared completely. */
  hasPicture: boolean;
  /** The version: a change names the one the person has seen. */
  updatedAt: string;
};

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

/** What one press of «Save» or «Remove the picture» sends, besides the version. */
export type OwnProductChange = { name?: string; categoryId?: string; removeImage?: true };

/** Whether the product already has every value that was sent. */
export const hasEveryValue = (
  product: OwnProduct,
  { name, categoryId, removeImage }: OwnProductChange
) =>
  (name === undefined || nameIsAlready(product, name)) &&
  (categoryId === undefined || product.categoryId === categoryId) &&
  (!removeImage || !product.hasPicture);

const isText = (value: unknown): value is string => typeof value === 'string';

/** A version as the server writes it, so that two of them can be compared. */
const isVersion = (value: unknown) =>
  isText(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

/** A product of an answer that the screen can rely on. */
export function isOwnProduct(value: unknown): value is OwnProduct {
  const product = value as OwnProduct | null;
  return (
    !!product &&
    [product.id, product.name, product.nameEn, product.categoryId].every(isText) &&
    (product.nameEs === null || isText(product.nameEs)) &&
    isText(product.category?.name) &&
    isText(product.category?.nameEn) &&
    typeof product.hasPicture === 'boolean' &&
    isVersion(product.updatedAt)
  );
}

/** What a read of the list told after a write whose outcome is not known (FR-16). */
export type OwnProductsRead =
  { status: 'read'; accountId: string; products: OwnProduct[] } | { status: 'unknown' };

export type Reconciliation =
  /** The read failed: nobody knows, the person may look again. */
  | { kind: 'unknown' }
  | { kind: 'other-account'; accountId: string; products: OwnProduct[] }
  /** The product is not there. For a deletion this is its success. */
  | { kind: 'gone'; products: OwnProduct[] }
  | { kind: 'saved'; product: OwnProduct; products: OwnProduct[] }
  /** Nothing has changed: the same press may go again, when the person makes it. */
  | { kind: 'not-saved'; product: OwnProduct; products: OwnProduct[] }
  /** Somebody else has changed it: both values are shown. */
  | { kind: 'conflict'; product: OwnProduct; products: OwnProduct[] };

/**
 * The one table of FR-16, for a change, for the removal of a picture and for a deletion. `sent` is
 * what the write tried to change, with the version it named; a deletion sends nothing.
 */
export function reconcile(
  read: OwnProductsRead,
  accountId: string,
  productId: string,
  sent: { change: OwnProductChange; updatedAt: string } | null
): Reconciliation {
  if (read.status !== 'read') return { kind: 'unknown' };
  const { products } = read;
  if (read.accountId !== accountId) {
    return { kind: 'other-account', accountId: read.accountId, products };
  }
  const product = products.find((one) => one.id === productId);
  if (!product) return { kind: 'gone', products };
  // A deletion that left the product there has not happened, whatever its version is now.
  if (!sent) return { kind: 'not-saved', product, products };
  if (hasEveryValue(product, sent.change)) return { kind: 'saved', product, products };
  if (product.updatedAt === sent.updatedAt) return { kind: 'not-saved', product, products };
  return { kind: 'conflict', product, products };
}
