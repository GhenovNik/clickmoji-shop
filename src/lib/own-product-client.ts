// The requests of «My products» and the meaning of each answer (AGE-2090, FR-12 and FR-16).
import {
  isOwnProduct,
  type OwnProduct,
  type OwnProductChange,
  type OwnProductsRead,
} from '@/lib/own-product';
import { provenChange, provenChoice, provenDone, type SentWrite } from '@/lib/own-product-answer';
import type { ProductCard } from '@/lib/product-card';

export type OwnProductAnswer =
  /** Written, or nothing was left to write; no product after a deletion. */
  | { kind: 'done'; product: OwnProduct | null }
  /** Nothing is written: the screen showed a former version. */
  | { kind: 'changed'; product: OwnProduct }
  | { kind: 'choice'; cards: ProductCard[]; canReject: boolean }
  /** Nothing is written, and the server tells why in the language of the person. */
  | { kind: 'refused'; message: string; retry: boolean; minutes: number | null }
  | { kind: 'signed-out' }
  /** Nobody knows from this answer what is stored: the list has to be read. */
  | { kind: 'reconcile' };

export type OwnProductEdit = OwnProductChange & {
  updatedAt: string;
  confirmation?: { name: string; rejected: string[] };
};

const isText = (value: unknown): value is string => typeof value === 'string';

/** The refusals that a press of «again» can pass: nothing was wrong with what was sent. */
const TRY_AGAIN = new Set(['PRODUCT_BUSY', 'PRODUCT_SEARCH_FAILED']);

async function send(sent: SentWrite, body?: OwnProductEdit): Promise<OwnProductAnswer> {
  let response: Response;
  let data: Record<string, unknown> | null;
  try {
    response = await fetch(`/api/account/products/${encodeURIComponent(sent.productId)}`, {
      method: body ? 'PATCH' : 'DELETE',
      ...(body && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    data = (await response.json()) as Record<string, unknown> | null;
  } catch {
    return { kind: 'reconcile' };
  }
  const { status } = response;
  if (status === 200) {
    const done = provenDone(sent, data);
    return done ? { kind: 'done', ...done } : { kind: 'reconcile' };
  }
  if (status === 401) return { kind: 'signed-out' };
  if (status === 409) {
    const product = data?.code === 'PRODUCT_CHANGED' && provenChange(sent, data);
    if (product) return { kind: 'changed', product };
    const choice = data?.code === 'PRODUCT_CHOICE_REQUIRED' && provenChoice(sent, data);
    return choice ? { kind: 'choice', ...choice } : { kind: 'reconcile' };
  }
  const message = data?.error;
  const code = isText(data?.code) ? data.code : '';
  // A 5xx without a code of this route may have come after the commit.
  const refused = [400, 403, 413, 429].includes(status) || (status === 503 && TRY_AGAIN.has(code));
  if (!refused || !isText(message)) return { kind: 'reconcile' };
  const seconds = Number(response.headers.get('Retry-After'));
  return {
    kind: 'refused',
    message,
    retry: TRY_AGAIN.has(code),
    minutes: status === 429 && seconds > 0 ? Math.ceil(seconds / 60) : null,
  };
}

export const editOwnProduct = (accountId: string, productId: string, edit: OwnProductEdit) =>
  send({ accountId, productId, edit }, edit);

export const deleteOwnProduct = (accountId: string, productId: string) =>
  send({ accountId, productId, edit: null });

export async function readOwnProducts(): Promise<OwnProductsRead | { status: 'signed-out' }> {
  try {
    const response = await fetch('/api/account/products', { cache: 'no-store' });
    if (response.status === 401) return { status: 'signed-out' };
    if (!response.ok) return { status: 'unknown' };
    const data = (await response.json()) as { accountId?: unknown; products?: unknown } | null;
    const { accountId, products } = data ?? {};
    // Two rows of one product would be two answers to one question.
    return isText(accountId) &&
      accountId !== '' &&
      Array.isArray(products) &&
      products.every(isOwnProduct) &&
      new Set(products.map(({ id }) => id)).size === products.length
      ? { status: 'read', accountId, products }
      : { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}
