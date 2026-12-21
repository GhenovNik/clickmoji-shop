import Image from 'next/image';
import { useLocale } from 'next-intl';
import { ProductPlaceholder } from '@/components/ui/ProductPlaceholder';
import { localizedName } from '@/lib/catalog-name';
import { cardId, cardImageUrl, cardName, type ProductCard } from '@/lib/product-card';

/** Existing products and variants to choose from; a tap takes the card. */
export function ProductCardList({
  cards,
  label,
  disabled,
  onPick,
}: {
  cards: ProductCard[];
  label: string;
  disabled?: boolean;
  onPick: (card: ProductCard) => void;
}) {
  const locale = useLocale();
  if (cards.length === 0) return null;
  return (
    <ul aria-label={label} className="space-y-2">
      {cards.map((card) => {
        const imageUrl = cardImageUrl(card, locale);
        return (
          <li key={cardId(card)}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(card)}
              className="flex min-h-14 w-full items-center gap-3 rounded-lg border border-gray-200 bg-white px-3 py-2 text-left transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {imageUrl ? (
                <Image
                  src={imageUrl}
                  alt=""
                  width={40}
                  height={40}
                  className="h-10 w-10 shrink-0 object-contain"
                />
              ) : (
                <ProductPlaceholder className="h-10 w-10" />
              )}
              <span className="min-w-0 flex-1 wrap-break-word">
                <span className="block font-medium text-gray-900">{cardName(card, locale)}</span>
                <span className="block text-sm text-gray-500">
                  {localizedName(card.category, locale)}
                </span>
              </span>
              <span aria-hidden className="text-xl font-semibold text-green-700">
                +
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
