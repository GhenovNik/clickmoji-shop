'use client';

import { usePartSearch } from '@/hooks/useCardSearch';
import type { ImportLine } from '@/lib/import-lines';
import { partsBeside } from '@/lib/import-search';
import type { ProductCard } from '@/lib/product-card';
import { exactOnly } from '@/lib/product-choice';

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
  const search = usePartSearch(line, true);
  if (!line) return { status: 'none' };
  if (search.status === 'failed') return search;
  if (search.status !== 'ready') return { status: 'checking' };
  if (partsBeside(line, search.cards).length > 0) return { status: 'divided' };
  const exact = exactOnly(search.cards);
  return { status: 'whole', ...(exact.length === 1 && { card: exact[0] }) };
}
