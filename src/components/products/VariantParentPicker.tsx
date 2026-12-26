'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useCardSearch } from '@/hooks/useCardSearch';
import type { ProductCard } from '@/lib/product-card';
import { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { ProductCardList } from './ProductCardList';

/** Asks which product a new variant belongs to. A variant that is found stands for its product. */
export default function VariantParentPicker({
  onPick,
  onCancel,
}: {
  onPick: (parent: ProductCard) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const [typed, setTyped] = useState('');
  const search = useCardSearch(typed);
  const products = [
    ...new Map(
      search.cards.map((card): [string, ProductCard] => [
        card.id,
        { ...card, matchedVariant: null },
      ])
    ).values(),
  ];

  return (
    <div className="modal-form">
      <ModalBody>
        <label htmlFor="variantParent" className="mb-2 block text-sm font-medium text-gray-700">
          {t('ownVariants.parentLabel')}
        </label>
        <input
          type="text"
          id="variantParent"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          placeholder={t('ownVariants.parentPlaceholder')}
          className="w-full rounded-lg border-2 border-gray-300 px-4 py-3 text-gray-900 focus:border-blue-500 focus:outline-none"
          autoFocus
        />
        <div className="mt-4 space-y-3 text-sm text-gray-700">
          {search.status === 'searching' && <p>{t('shared.searchChecking')}</p>}
          {search.status === 'failed' && (
            <p role="alert" className="text-red-600">
              {t('shared.searchFailed')}
            </p>
          )}
          {search.status === 'ready' && (
            <p role="status">
              {t(products.length > 0 ? 'ownVariants.parentChoose' : 'ownVariants.parentNone')}
            </p>
          )}
          <ProductCardList
            cards={products}
            label={t('ownVariants.parentChoose')}
            onPick={onPick}
            // As in the form that comes next.
            className="hyphens-manual"
          />
        </div>
      </ModalBody>
      <ModalFooter className="flex flex-col-reverse gap-3 sm:flex-row">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 rounded-lg border-2 border-gray-300 px-4 py-3 font-semibold text-gray-700 transition-colors hover:bg-gray-50"
        >
          {tCommon('cancel')}
        </button>
        {search.status === 'failed' && (
          <button
            type="button"
            onClick={search.retry}
            className="flex-1 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-3 font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700"
          >
            {t('shared.searchRetry')}
          </button>
        )}
      </ModalFooter>
    </div>
  );
}
