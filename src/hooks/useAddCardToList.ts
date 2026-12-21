'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ProductCard } from '@/lib/product-card';
import { queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';

/** Puts an existing card, the found variant included, into a list. Creates no product. */
export function useAddCardToList() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      listId,
      card,
      note,
    }: {
      listId: string;
      card: ProductCard;
      note?: string;
    }) => {
      const response = await fetch(`/api/lists/${listId}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              productId: card.id,
              variantId: card.matchedVariant?.id ?? null,
              ...(note && { note }),
            },
          ],
        }),
      });
      if (!response.ok) throw new Error('Failed to add the card');
    },
    onSuccess: (_, { listId }) => {
      refreshQueryCache(queryClient, [queryKeys.lists(), queryKeys.list(listId)]);
    },
  });
}
