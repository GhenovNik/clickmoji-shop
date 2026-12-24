'use client';

import { useTranslations } from 'next-intl';
import { ProductCardList } from '@/components/products/ProductCardList';
import { usePartSearch } from '@/hooks/useCardSearch';
import { partsBeside } from '@/lib/import-search';
import type { importLineAt } from '@/lib/import-lines';
import type { ProductCard } from '@/lib/product-card';

type LinePlace = NonNullable<ReturnType<typeof importLineAt>>;

/**
 * Existing cards for the row being edited, by the caret in it. As on the server, a part of a composite
 * line is looked at only while the whole line has no exact card; `part` tells which one a card belongs to.
 */
export function ImportLineHints({
  place,
  disabled,
  onPick,
}: {
  place: LinePlace | null;
  disabled: boolean;
  onPick: (card: ProductCard, part?: number) => void;
}) {
  const part = place?.line.parts[place.part];
  const whole = usePartSearch(place?.line ?? null);
  const ofPart = usePartSearch(part ?? null);
  const t = useTranslations('catalog.shared');
  if (!place) return null;

  // Until the catalog has answered about the whole line, nobody knows whether it has parts.
  const divided = whole.status === 'ready' && partsBeside(place.line, whole.cards).length > 0;
  const byPart = divided && ofPart.cards.length > 0;
  const cards = byPart ? ofPart.cards : whole.cards;
  const failed = [whole, ofPart].find((search) => search.status === 'failed');

  return (
    <div className="mt-2 space-y-2 text-sm text-gray-700">
      {cards.length > 0 && <p>{t('existingCards')}</p>}
      <ProductCardList
        cards={cards}
        label={t('existingCards')}
        disabled={disabled}
        onPick={(card) => onPick(card, byPart ? place.part : undefined)}
      />
      {failed?.status === 'failed' && (
        <p>
          {t('searchFailed')}{' '}
          <button type="button" onClick={failed.retry} className="min-h-11 text-blue-700 underline">
            {t('searchRetry')}
          </button>
        </p>
      )}
    </div>
  );
}
