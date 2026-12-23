'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from 'next-intl';
import { useSessionVerificationPending } from '@/providers/QueryProvider';
import type { ProductCard } from '@/lib/product-card';
import { queryKeys } from '@/lib/query-keys';

export const DEBOUNCE_MS = 300;

/**
 * `ready` and `failed` always belong to the term as it is typed now: an answer for an earlier term
 * is reported as `searching`, so nobody creates a product on it (AGE-1979, FR-7).
 */
export type CardSearch =
  | { status: 'idle' | 'searching'; cards: [] }
  | { status: 'failed'; cards: []; retry: () => void }
  | { status: 'ready'; cards: ProductCard[] };

/** The one request the window makes for words: `GET /api/search`. */
export async function searchCards(term: string, locale: string): Promise<ProductCard[]> {
  const response = await fetch(
    `/api/search?q=${encodeURIComponent(term)}&locale=${encodeURIComponent(locale)}`
  );
  if (!response.ok) throw new Error('Search failed');
  const cards: unknown = await response.json();
  if (!Array.isArray(cards)) throw new Error('Search answered without a list');
  return cards;
}

/** Existing cards for what the person is typing. */
export function useCardSearch(typed: string): CardSearch {
  const term = typed.trim();
  const locale = useLocale();
  const sessionPending = useSessionVerificationPending();
  const [settled, setSettled] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSettled(term), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  const query = useQuery({
    queryKey: queryKeys.searchQuery(settled, locale),
    queryFn: () => searchCards(settled, locale),
    enabled: settled.length > 0 && !sessionPending,
  });

  if (!term) return { status: 'idle', cards: [] };
  if (settled !== term || sessionPending) return { status: 'searching', cards: [] };
  if (query.fetchStatus === 'fetching' && !query.isSuccess) {
    return { status: 'searching', cards: [] };
  }
  // A paused query waits for the network: the search has not answered.
  if (query.isSuccess) return { status: 'ready', cards: query.data };
  return { status: 'failed', cards: [], retry: () => void query.refetch() };
}
