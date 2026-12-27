// Whether an answer of the three routes proves what became of one write (AGE-2090, FR-16). It is
// pure and runs before anything changes: an answer that does not pass the schema, of another account
// or product, with a version that cannot be the next one, or without what was sent, is no answer,
// and the list is read.
import { hasEveryValue, type OwnProductChange } from '@/lib/own-product';
import {
  changedAnswerSchema,
  choiceAnswerSchema,
  deletedAnswerSchema,
  savedAnswerSchema,
  withFoundVariant,
  type OwnProduct,
} from '@/lib/own-product-schema';
import type { ProductCard } from '@/lib/product-card';

/** What one request sent. A deletion has no change and names no version. */
export type SentWrite = {
  accountId: string;
  productId: string;
  edit: (OwnProductChange & { updatedAt: string }) | null;
};

/** The product of the answer, when it is the sent one of the sent account. */
const isSent = (sent: SentWrite, accountId: string, productId: string) =>
  accountId === sent.accountId && productId === sent.productId;

const olderThan = (version: string, other: string) => Date.parse(version) < Date.parse(other);

/** A 200: the deletion is confirmed, or the product has every sent value and no former version. */
export function provenDone(sent: SentWrite, data: unknown): { product: OwnProduct | null } | null {
  const { edit } = sent;
  if (!edit) {
    const answer = deletedAnswerSchema.safeParse(data).data;
    return answer && isSent(sent, answer.accountId, answer.productId) ? { product: null } : null;
  }
  const answer = savedAnswerSchema.safeParse(data).data;
  if (!answer || !isSent(sent, answer.accountId, answer.product.id)) return null;
  const { product } = answer;
  return hasEveryValue(product, edit) && !olderThan(product.updatedAt, edit.updatedAt)
    ? { product }
    : null;
}

/** A 409 `PRODUCT_CHANGED`: a later version that lacks something of what was sent. */
export function provenChange(sent: SentWrite, data: unknown): OwnProduct | null {
  const { edit } = sent;
  const answer = changedAnswerSchema.safeParse(data).data;
  if (!edit || !answer || !isSent(sent, answer.accountId, answer.product.id)) return null;
  const { product } = answer;
  return olderThan(edit.updatedAt, product.updatedAt) && !hasEveryValue(product, edit)
    ? product
    : null;
}

/** A 409 `PRODUCT_CHOICE_REQUIRED`: cards for the name that was sent. */
export function provenChoice(
  sent: SentWrite,
  data: unknown
): { cards: ProductCard[]; canReject: boolean } | null {
  const answer = choiceAnswerSchema.safeParse(data).data;
  if (sent.edit?.name === undefined || !answer) return null;
  if (!isSent(sent, answer.accountId, answer.productId)) return null;
  return {
    cards: answer.cards.map(withFoundVariant),
    // «Keep my name» turns down similar cards; a card of the name itself cannot be turned down.
    canReject: answer.cards.every((card) => card.match !== 'exact'),
  };
}
