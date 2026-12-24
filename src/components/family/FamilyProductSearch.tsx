'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Search } from 'lucide-react';
import { ProductSearchRows } from '@/components/products/ProductSearchRows';
import { familyRequest } from '@/hooks/family/family-request';
import { familyRetry, useFamilyErrorText, useFamilyRefusal } from '@/hooks/family/useFamily';
import { useAddFamilyItems } from '@/hooks/family/useFamilyList';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import type { ProductCard } from '@/lib/product-card';
import { familyKeys } from '@/lib/query-keys';

/**
 * The search of a family list: the shared catalogue only. A product that is not in it cannot be
 * created from here, so nothing offers that.
 */
export default function FamilyProductSearch({
  listId,
  membership,
}: {
  listId: string;
  membership: string | null;
}) {
  const t = useTranslations('family');
  const tCatalog = useTranslations('catalog');
  const locale = useLocale();
  const router = useRouter();
  const addItems = useAddFamilyItems(membership, listId);
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  const [typed, setTyped] = useState('');
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string | null>>({});
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  useEffect(() => {
    const onPress = (event: MouseEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPress);
    return () => document.removeEventListener('mousedown', onPress);
  }, []);

  const query = useQuery({
    queryKey: familyKeys.search(membership ?? '', term, locale),
    queryFn: ({ signal }) =>
      familyRequest<{ products: ProductCard[] }>(
        `/search?q=${encodeURIComponent(term)}&locale=${encodeURIComponent(locale)}`,
        { membership, signal }
      ).then(({ products }) => products),
    enabled: membership !== null && term.length > 0,
    retry: familyRetry,
  });
  useEffect(() => refuse(query.error), [query.error, refuse]);

  const add = async (product: ProductCard) => {
    if (adding) return;
    setAdding(true);
    setError(null);
    try {
      const variantId = product.matchedVariant?.id ?? selectedVariants[product.id] ?? null;
      await addItems([{ productId: product.id, variantId }]);
      setTyped('');
      setTerm('');
      setOpen(false);
      setSelectedVariants({});
      router.push(`${FAMILY_LISTS_PATH}/${listId}`);
    } catch (caught) {
      setError(caught);
    } finally {
      setAdding(false);
    }
  };

  const products = query.data ?? [];
  const searching = typed.trim() !== term || query.isPending;
  return (
    <div
      ref={boxRef}
      className="relative mx-auto w-full max-w-md"
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false);
      }}
    >
      <div className="relative">
        <input
          type="text"
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
            setError(null);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder={t('list.searchPlaceholder')}
          aria-label={t('list.searchPlaceholder')}
          className="min-h-11 w-full rounded-xl border-2 border-gray-300 bg-white px-4 py-2 pr-10 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
        />
        <Search
          className="absolute right-3 top-1/2 size-5 -translate-y-1/2 text-gray-400"
          aria-hidden="true"
        />
      </div>
      {error !== null && (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {errorText(error)}
        </p>
      )}
      {open && typed.trim() && (
        <div className="absolute z-10 mt-2 max-h-96 w-full overflow-y-auto rounded-xl bg-white text-left shadow-lg">
          {products.length > 0 ? (
            <ProductSearchRows
              products={products}
              adding={adding}
              selectedVariants={selectedVariants}
              onSelectVariant={(productId, variantId) =>
                setSelectedVariants((current) => ({ ...current, [productId]: variantId }))
              }
              onAdd={(product) => void add(product)}
            />
          ) : searching ? (
            <p className="p-4 text-center text-gray-500">{tCatalog('search.searching')}</p>
          ) : query.isError ? (
            <div className="p-4 text-center">
              <p role="alert" className="mb-3 text-red-600">
                {tCatalog('shared.searchFailed')}
              </p>
              <button
                type="button"
                onClick={() => void query.refetch()}
                className="min-h-11 text-blue-600 underline"
              >
                {tCatalog('shared.searchRetry')}
              </button>
            </div>
          ) : (
            <p role="status" className="p-4 text-center text-gray-500">
              {t('list.nothingFound')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
