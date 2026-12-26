'use client';

import { useQueryClient } from '@tanstack/react-query';
import type { Product } from '@/hooks/useProductSelection';
import { cardId, type ProductCard } from '@/lib/product-card';
import { changedBy, queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';
import { ServerMessageError } from '@/lib/smart-create';

export type ProductVariant = NonNullable<Product['variants']>[number];

/** The product or the variant is not there any more, or the switch has been turned off. */
export class VariantGoneError extends Error {}

export type VariantSave =
  | { kind: 'saved'; variant: ProductVariant }
  /** Nothing is saved: a card has this name (`canReject` is false) or is similar to it. */
  | { kind: 'choice'; cards: ProductCard[]; canReject: boolean };

/** The answer of a request that was not refused; null when it cannot be read. */
async function send(
  method: 'POST' | 'PATCH' | 'DELETE',
  { productId, variantId }: { productId: string; variantId?: string },
  body?: object
) {
  const response = await fetch(
    `/api/products/${productId}/variants${variantId ? `/${variantId}` : ''}`,
    {
      method,
      ...(body && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    }
  );
  const data = await response.json().catch(() => null);
  if (response.ok || (response.status === 409 && Array.isArray(data?.cards))) return data;
  if (response.status === 404) throw new VariantGoneError();
  if (typeof data?.error === 'string') throw new ServerMessageError(data.error);
  throw new Error('No readable answer');
}

/** The writes of a person's own variant. Every place that shows it is read again after them. */
export function useOwnVariantWrites() {
  const client = useQueryClient();
  const refresh = () => refreshQueryCache(client, changedBy.ownVariant());

  const write = async <T>(request: () => Promise<T>): Promise<T> => {
    try {
      return await request();
    } catch (error) {
      // A refusal with a text has written nothing. After any other failure nobody knows.
      if (!(error instanceof ServerMessageError)) refresh();
      throw error;
    }
  };

  return {
    /** Makes a variant of the product, or renames `variantId`. `shown` are the rejected cards. */
    save: (
      target: { productId: string; variantId?: string },
      name: string,
      shown: ProductCard[]
    ): Promise<VariantSave> =>
      write(async () => {
        const data = await send(target.variantId ? 'PATCH' : 'POST', target, {
          name,
          confirmation: { name, rejected: shown.map(cardId) },
        });
        if (Array.isArray(data?.cards)) {
          return { kind: 'choice', cards: data.cards, canReject: data.canReject === true };
        }
        if (typeof data?.variant?.id !== 'string') throw new Error('No readable answer');
        refresh();
        return { kind: 'saved', variant: data.variant };
      }),

    /** Ends well also when the variant is gone already. */
    remove: ({ id, category }: Product, variantId: string): Promise<void> =>
      write(async () => {
        try {
          const data = await send('DELETE', { productId: id, variantId });
          if (data?.success !== true) throw new Error('No readable answer');
        } catch (error) {
          if (!(error instanceof VariantGoneError)) throw error;
        }
        // At once: the window closes now, and the focus must not return to a chip that is leaving.
        client.setQueriesData<Product[]>(
          { queryKey: queryKeys.categoryProducts(category.id) },
          (products) =>
            products?.map((product) =>
              product.id === id
                ? { ...product, variants: product.variants?.filter((one) => one.id !== variantId) }
                : product
            )
        );
        refresh();
      }),
  };
}
