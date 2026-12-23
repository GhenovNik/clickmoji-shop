'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from 'next-intl';
import { DEBOUNCE_MS, searchCards } from '@/hooks/useCardSearch';
import { parseImportLine, type ImportLine } from '@/lib/import-lines';
import { partsBeside, searchNames } from '@/lib/import-search';
import type { ProductCard } from '@/lib/product-card';
import { exactOnly } from '@/lib/product-choice';
import { queryKeys } from '@/lib/query-keys';
import { useSessionVerificationPending } from '@/providers/QueryProvider';

/**
 * Whether the import will divide a line with several names. `checking` and `failed` say that nobody
 * knows yet: the division may be shown, but not as the final one.
 */
export type LineDivision =
  /** The line is not one the import would divide; nothing is asked. */
  | { status: 'none' | 'checking' | 'divided' }
  | { status: 'failed'; retry: () => void }
  /** The catalog has the whole line; `card` when there is one such card, which the import takes. */
  | { status: 'whole'; card?: ProductCard };

/** Asks the catalog about the whole line by the rules of the import route; null asks nothing. */
export function useLineDivision(line: ImportLine | null): LineDivision {
  const text = line?.text ?? '';
  const locale = useLocale();
  const sessionPending = useSessionVerificationPending();
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const query = useQuery({
    queryKey: queryKeys.searchLine(settled, locale),
    queryFn: async () => {
      const search = (terms: string[]) =>
        Promise.all(terms.map((term) => searchCards(term, locale)));
      const [{ cards }] = await searchNames(search, [{ part: parseImportLine(settled) }]);
      return cards;
    },
    enabled: text !== '' && settled === text && !sessionPending,
  });

  if (!line) return { status: 'none' };
  if (settled !== text || sessionPending) return { status: 'checking' };
  if (query.isSuccess) {
    if (partsBeside(line, query.data).length > 0) return { status: 'divided' };
    const exact = exactOnly(query.data);
    return { status: 'whole', ...(exact.length === 1 && { card: exact[0] }) };
  }
  if (query.fetchStatus === 'fetching') return { status: 'checking' };
  return { status: 'failed', retry: () => void query.refetch() };
}
