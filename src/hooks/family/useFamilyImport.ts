'use client';

import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { ImportPlace } from '@/hooks/import-place';
import { MEMBERSHIP_HEADER } from '@/lib/family/protocol';
import type { ProductCard } from '@/lib/product-card';
import { familyKeys } from '@/lib/query-keys';
import { familyRefusal, familyRequest } from './family-request';
import { familyRetry, useFamilyRefusal } from './useFamily';
import { useFamilyProducts } from './useFamilyProducts';

/** The import window of one list, for one membership. */
export function useFamilyImport(
  membership: string,
  list: { id: string; name: string; family: string }
): ImportPlace {
  const client = useQueryClient();
  const refuse = useFamilyRefusal();
  const t = useTranslations('family');
  const { pictures, pictureSaved } = useFamilyProducts(membership, list.id);
  const { id, name, family } = list;

  return useMemo(() => {
    const path = `/lists/${encodeURIComponent(id)}/import`;
    const refresh = (createdProducts: boolean) => {
      for (const queryKey of [
        familyKeys.list(membership, id),
        familyKeys.lists(membership),
        ...(createdProducts ? [familyKeys.searches(membership)] : []),
      ]) {
        void client.invalidateQueries({ queryKey });
      }
    };
    return {
      url: `/api/family${path}`,
      headers: { [MEMBERSHIP_HEADER]: membership },
      onRefusal: (answer) => {
        const refusal = familyRefusal(answer, path, membership);
        if (!refusal) return;
        refuse(refusal);
        // Another member may have completed the list: the screen behind the window shows it.
        refresh(false);
      },
      refresh,
      target: t('import.target', { list: name, family }),
      catalogue: t('product.catalogue'),
      search: {
        key: (line, locale) => familyKeys.searchLine(membership, line, locale),
        cards: (term, locale) =>
          familyRequest<{ products: ProductCard[] }>(
            `/search?q=${encodeURIComponent(term)}&locale=${encodeURIComponent(locale)}`,
            { membership }
          ).then(
            ({ products }) => products,
            (error: unknown) => {
              refuse(error);
              throw error;
            }
          ),
        retry: familyRetry,
      },
      pictures,
      onPictureSaved: pictureSaved,
    };
  }, [client, family, id, membership, name, pictures, pictureSaved, refuse, t]);
}
