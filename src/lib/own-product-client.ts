// The requests of «My products» and the meaning of each answer (AGE-2090, FR-12 and FR-16).
import type { OwnProduct, OwnProductChange, OwnProductsRead } from '@/lib/own-product';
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

function isOwnProduct(value: unknown): value is OwnProduct {
  const product = value as OwnProduct | null;
  return (
    !!product &&
    [product.id, product.name, product.nameEn, product.categoryId, product.updatedAt].every(
      isText
    ) &&
    isText(product.category?.name) &&
    isText(product.category?.nameEn) &&
    typeof product.hasPicture === 'boolean'
  );
}

/** The refusals that a press of «again» can pass: nothing was wrong with what was sent. */
const TRY_AGAIN = new Set(['PRODUCT_BUSY', 'PRODUCT_SEARCH_FAILED']);

async function send(
  productId: string,
  method: 'PATCH' | 'DELETE',
  body?: OwnProductEdit
): Promise<OwnProductAnswer> {
  let response: Response;
  let data: Record<string, unknown> | null;
  try {
    response = await fetch(`/api/account/products/${encodeURIComponent(productId)}`, {
      method,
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
    if (method === 'DELETE') {
      return data?.success === true ? { kind: 'done', product: null } : { kind: 'reconcile' };
    }
    return isOwnProduct(data?.product)
      ? { kind: 'done', product: data.product }
      : { kind: 'reconcile' };
  }
  if (status === 401) return { kind: 'signed-out' };
  if (status === 409 && data?.code === 'PRODUCT_CHANGED' && isOwnProduct(data.product)) {
    return { kind: 'changed', product: data.product };
  }
  if (status === 409 && data?.code === 'PRODUCT_CHOICE_REQUIRED' && Array.isArray(data.cards)) {
    return {
      kind: 'choice',
      cards: data.cards as ProductCard[],
      canReject: data.canReject === true,
    };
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

export const editOwnProduct = (productId: string, edit: OwnProductEdit) =>
  send(productId, 'PATCH', edit);

export const deleteOwnProduct = (productId: string) => send(productId, 'DELETE');

export async function readOwnProducts(): Promise<OwnProductsRead | { status: 'signed-out' }> {
  try {
    const response = await fetch('/api/account/products', { cache: 'no-store' });
    if (response.status === 401) return { status: 'signed-out' };
    if (!response.ok) return { status: 'unknown' };
    const data = (await response.json()) as { accountId?: unknown; products?: unknown } | null;
    return isText(data?.accountId) &&
      Array.isArray(data.products) &&
      data.products.every(isOwnProduct)
      ? { status: 'read', accountId: data.accountId, products: data.products }
      : { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}
