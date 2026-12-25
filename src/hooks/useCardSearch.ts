'use client';

import { useContext, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from 'next-intl';
import { partNames, searchNames } from '@/lib/import-search';
import type { ImportPart } from '@/lib/import-lines';
import { useSessionVerificationPending } from '@/providers/QueryProvider';
import type { ProductCard } from '@/lib/product-card';
import { ImportSearchContext } from '@/hooks/import-place';
import { useQueryView } from '@/hooks/useQueryView';
import { queryKeys } from '@/lib/query-keys';

const DEBOUNCE_MS = 300;

/**
 * `ready` and `failed` always belong to the term as it is typed now: an answer for an earlier term
 * is reported as `searching`, so nobody creates a product on it (AGE-1979, FR-7).
 */
export type CardSearch =
  | { status: 'idle' | 'searching'; cards: [] }
  | { status: 'failed'; cards: []; retry: () => void }
  | { status: 'ready'; cards: ProductCard[] };

/** The one request the window makes for words: `GET /api/search`. */
async function searchCards(term: string, locale: string): Promise<ProductCard[]> {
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
  return useSettledSearch(term, queryKeys.searchQuery, (locale) => searchCards(term, locale));
}

/**
 * Existing cards for a line or a part of the import, by the rules of the import route and from the
 * products its list may have. With `atOnce` the first question does not wait: nobody is typing.
 */
export function usePartSearch(part: ImportPart | null, atOnce = false): CardSearch {
  const place = useContext(ImportSearchContext);
  const cardsOf = place?.cards ?? searchCards;
  const term = part ? JSON.stringify([partNames(part), part.cut?.whole ?? []]) : '';
  const search = async (locale: string) => {
    const all = (terms: string[]) => Promise.all(terms.map((one) => cardsOf(one, locale)));
    const found = await searchNames(all, part ? [{ part }] : []);
    return found.flatMap(({ cards }) => cards);
  };
  return useSettledSearch(
    term,
    place?.key ?? queryKeys.searchLine,
    search,
    atOnce,
    place ? { retry: place.retry } : undefined
  );
}

function useSettledSearch(
  term: string,
  keyOf: (term: string, locale: string) => readonly unknown[],
  search: (locale: string) => Promise<ProductCard[]>,
  atOnce = false,
  options?: { retry: (failures: number, error: Error) => boolean }
): CardSearch {
  const locale = useLocale();
  const sessionPending = useSessionVerificationPending();
  const [settled, setSettled] = useState(atOnce ? term : '');
  useEffect(() => {
    const timer = setTimeout(() => setSettled(term), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  const queryKey = keyOf(settled, locale);
  const query = useQuery({
    queryKey,
    queryFn: () => search(locale),
    enabled: settled.length > 0 && settled === term && !sessionPending,
    ...options,
  });
  const view = useQueryView(query, queryKey, { empty: !query.data?.length });

  if (!term) return { status: 'idle', cards: [] };
  if (settled !== term || sessionPending) return { status: 'searching', cards: [] };
  // The key holds the settled term, so data that outlived a failed refresh is about this term too.
  if (view === 'ready' && query.data) return { status: 'ready', cards: query.data };
  // `loading` is also an empty answer known to be outdated: a product may have been created since.
  if (view === 'loading') return { status: 'searching', cards: [] };
  // A paused query waits for the network: the search has not answered.
  return { status: 'failed', cards: [], retry: () => void query.refetch() };
}
