// Whether an answer of the three routes proves what became of one write (AGE-2090, FR-16). It is
// pure and runs before anything changes: an answer of another account or product, with a version
// that cannot be the next one, or without what was sent, is no answer, and the list is read.
import {
  hasEveryValue,
  isOwnProduct,
  type OwnProduct,
  type OwnProductChange,
} from '@/lib/own-product';
import type { ProductCard } from '@/lib/product-card';

/** What one request sent. A deletion has no change and names no version. */
export type SentWrite = {
  accountId: string;
  productId: string;
  edit: (OwnProductChange & { updatedAt: string }) | null;
};

type Body = Record<string, unknown> | null;

const isText = (value: unknown): value is string => typeof value === 'string';

/** Enough of a card to show it and to turn it down. */
function isCard(value: unknown): value is ProductCard {
  const card = value as ProductCard | null;
  const named = (one: { id?: unknown; name?: unknown; nameEn?: unknown } | null | undefined) =>
    !!one && [one.id, one.name, one.nameEn].every(isText);
  return (
    named(card) &&
    isText(card!.category?.name) &&
    isText(card!.category?.nameEn) &&
    (card!.matchedVariant === null || named(card!.matchedVariant))
  );
}

/** The product of the answer, when it is the sent one of the sent account. */
const sentProduct = (sent: SentWrite, data: Body): OwnProduct | null =>
  data?.accountId === sent.accountId &&
  isOwnProduct(data.product) &&
  data.product.id === sent.productId
    ? data.product
    : null;

const olderThan = (version: string, other: string) => Date.parse(version) < Date.parse(other);

/** A 200: the deletion is confirmed, or the product has every sent value and no former version. */
export function provenDone(sent: SentWrite, data: Body): { product: OwnProduct | null } | null {
  const { edit } = sent;
  if (!edit) {
    const confirmed =
      data?.success === true &&
      data.accountId === sent.accountId &&
      data.productId === sent.productId;
    return confirmed ? { product: null } : null;
  }
  const product = sentProduct(sent, data);
  return product && hasEveryValue(product, edit) && !olderThan(product.updatedAt, edit.updatedAt)
    ? { product }
    : null;
}

/** A 409 `PRODUCT_CHANGED`: a later version that lacks something of what was sent. */
export function provenChange(sent: SentWrite, data: Body): OwnProduct | null {
  const { edit } = sent;
  const product = edit && sentProduct(sent, data);
  return product && olderThan(edit.updatedAt, product.updatedAt) && !hasEveryValue(product, edit)
    ? product
    : null;
}

/** A 409 `PRODUCT_CHOICE_REQUIRED`: cards for the name that was sent. */
export function provenChoice(
  sent: SentWrite,
  data: Body
): { cards: ProductCard[]; canReject: boolean } | null {
  if (
    sent.edit?.name === undefined ||
    data?.accountId !== sent.accountId ||
    data.productId !== sent.productId ||
    !Array.isArray(data.cards) ||
    data.cards.length === 0 ||
    !data.cards.every(isCard) ||
    typeof data.canReject !== 'boolean'
  ) {
    return null;
  }
  return { cards: data.cards, canReject: data.canReject };
}
