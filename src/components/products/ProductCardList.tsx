import { useLocale } from 'next-intl';
import { ProductImage } from '@/components/ui/ProductImage';
import { LocalizedName, VariantSuffix } from '@/components/ui/LocalizedName';
import { namesOf } from '@/lib/catalog-name';
import { cn } from '@/lib/utils';
import { cardId, cardImageUrl, type ProductCard } from '@/lib/product-card';

/** Existing products and variants to choose from; a tap takes the card. */
export function ProductCardList({
  cards,
  label,
  disabled,
  onPick,
  className,
}: {
  cards: ProductCard[];
  label: string;
  disabled?: boolean;
  onPick: (card: ProductCard) => void;
  className?: string;
}) {
  const locale = useLocale();
  if (cards.length === 0) return null;
  return (
    <ul aria-label={label} className={cn('space-y-2', className)}>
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
              <ProductImage src={imageUrl} alt="" size={40} className="h-10 w-10 shrink-0" />
              <span className="min-w-0 flex-1 wrap-break-word">
                <LocalizedName
                  names={namesOf(card)}
                  locale={locale}
                  primaryOnly
                  primaryClassName="block font-medium text-gray-900"
                  suffix={
                    card.matchedVariant && (
                      <VariantSuffix names={namesOf(card.matchedVariant)} locale={locale} />
                    )
                  }
                />
                <LocalizedName
                  names={namesOf(card.category)}
                  locale={locale}
                  primaryOnly
                  primaryClassName="block text-sm text-gray-500"
                />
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
