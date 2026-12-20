'use client';

import { useTranslations } from 'next-intl';
import { ProductCardList } from '@/components/products/ProductCardList';
import { useCardSearch } from '@/hooks/useCardSearch';
import type { importLineAt } from '@/lib/import-lines';
import type { ProductCard } from '@/lib/product-card';

export type LinePlace = NonNullable<ReturnType<typeof importLineAt>>;

/**
 * Existing cards for the line with the caret. As on the server, a part of a composite line is
 * looked at only while the whole line has no exact card; `part` tells which one a card belongs to.
 */
export function ImportLineHints({
  place,
  disabled,
  onPick,
}: {
  place: LinePlace | null;
  disabled: boolean;
  onPick: (card: ProductCard, place: LinePlace, part?: number) => void;
}) {
  const part = place?.line.parts[place.part];
  const whole = useCardSearch(place?.line.name ?? '');
  const ofPart = useCardSearch(part?.name ?? '');
  const t = useTranslations('catalog.shared');
  if (!place) return null;

  const wholeIsExact = whole.cards.some(({ match }) => match === 'exact');
  const byPart = !wholeIsExact && ofPart.cards.length > 0;
  const cards = byPart ? ofPart.cards : whole.cards;
  const failed = [whole, ofPart].find((search) => search.status === 'failed');

  return (
    <div className="mt-2 space-y-2 text-sm text-gray-700">
      {cards.length > 0 && <p>{t('existingCards')}</p>}
      <ProductCardList
        cards={cards}
        label={t('existingCards')}
        disabled={disabled}
        onPick={(card) => onPick(card, place, byPart ? place.part : undefined)}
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
