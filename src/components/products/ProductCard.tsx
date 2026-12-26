'use client';

import { Ellipsis, Star } from 'lucide-react';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { useLocale, useTranslations } from 'next-intl';
import { useLongPress } from '@/hooks/useLongPress';
import type { ProductVariant } from '@/hooks/useOwnVariantWrites';
import type { Product } from '@/hooks/useProductSelection';
import { localizedName, namePair, namesOf } from '@/lib/catalog-name';
import { LocalizedName } from '@/components/ui/LocalizedName';
import { productImageUrl, variantImageUrl } from '@/lib/product-image';
import { ProductImage } from '@/components/ui/ProductImage';
import { productNameClassName } from './product-name';
import ProductActionsMenu from './ProductActionsMenu';
import VariantMenu from './VariantMenu';
import { openModalFromTrigger } from '@/components/ui/Modal';

interface ProductCardProps {
  product: Product;
  isSelected: boolean;
  isFavorite: boolean;
  showFavorite: boolean;
  selectedVariantId?: string | null;
  favoriteVariantIds?: ReadonlySet<string>;
  onToggle: (product: Product) => void;
  onSelectVariant?: (product: Product, variantId: string) => void;
  onToggleFavorite: (productId: string) => void;
  onToggleVariantFavorite?: (variantId: string) => void;
  /** Given when favorites are closed for this person: every star of the card calls only this. */
  onFavoriteRefused?: () => void;
  /** Given where this person may make own variants: the card then has a menu of actions. */
  onAddVariant?: (product: Product) => void;
  onRenameVariant?: (product: Product, variant: ProductVariant) => void;
  /** Given where the own variants of this person are shown. */
  onDeleteVariant?: (product: Product, variant: ProductVariant) => void;
}

export default function ProductCard({
  product,
  isSelected,
  isFavorite,
  showFavorite,
  selectedVariantId,
  favoriteVariantIds,
  onToggle,
  onSelectVariant,
  onToggleFavorite,
  onToggleVariantFavorite,
  onFavoriteRefused,
  onAddVariant,
  onRenameVariant,
  onDeleteVariant,
}: ProductCardProps) {
  const t = useTranslations('catalog.shared');
  const tOwn = useTranslations('catalog.ownVariants');
  const locale = useLocale();
  const [variantsOpen, setVariantsOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const name = localizedName(product, locale);
  const hasSecondary = namePair(namesOf(product), locale).secondary !== undefined;
  const variants = product.variants ?? [];
  const pickedVariant = isSelected
    ? variants.find((variant) => variant.id === selectedVariantId)
    : undefined;
  const productPicture = productImageUrl(product, locale);
  const picture = variantImageUrl(product, pickedVariant, locale);

  const handleFavoriteClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (onFavoriteRefused) openModalFromTrigger(onFavoriteRefused)(e);
    else onToggleFavorite(product.id);
  };

  // One window at a time: the menu gives the focus back to its chip first, and the window that
  // explains the refusal returns it there.
  const handleRefusedVariant =
    onFavoriteRefused &&
    (() => {
      flushSync(() => setVariantsOpen(false));
      onFavoriteRefused();
    });

  const longPress = useLongPress(
    onAddVariant &&
      ((card) => {
        card.focus({ preventScroll: true });
        setActionsOpen(true);
      })
  );
  // The menu gives the focus back to the card first, and the next window returns it there.
  const fromVariants = (open: ((product: Product, variant: ProductVariant) => void) | undefined) =>
    open &&
    ((variant: ProductVariant) => {
      flushSync(() => setVariantsOpen(false));
      open(product, variant);
    });

  return (
    <div className="relative h-full">
      <button
        data-testid="product-card"
        data-product-id={product.id}
        onClick={() => onToggle(product)}
        {...longPress}
        className={`
          ${longPress ? 'select-none [-webkit-touch-callout:none]' : ''}
          w-full h-[116px] md:h-[156px] bg-white rounded-2xl px-1.5 py-2.5 md:p-3 shadow-md transition-all
          ${isSelected ? 'ring-4 ring-green-500 scale-95' : 'hover:shadow-lg hover:scale-105'}
        `}
      >
        <div className="text-center">
          <div className="relative mx-auto mb-1 h-12 w-12 md:h-20 md:w-20 shrink-0 flex items-center justify-center overflow-hidden">
            {/* Only a choice changes one picture for the other in place; a new picture of the product
                itself starts anew. */}
            <ProductImage
              key={productPicture}
              src={picture}
              alt={name}
              size={80}
              className="h-12 w-12 md:h-20 md:w-20"
              placeholderUntilLoaded
            />
          </div>
          <div className="h-[44px] md:h-[48px] flex items-center justify-center">
            <LocalizedName
              names={namesOf(product)}
              locale={locale}
              className="text-center"
              primaryClassName={productNameClassName(name, hasSecondary)}
              secondaryClassName="truncate"
            />
          </div>
        </div>
      </button>

      {/* Variants stay out of the way: a small chip on the card's bottom edge opens them, and
          shows the picked one once a variant is in the selection. */}
      {variants.length > 0 && (
        <button
          type="button"
          onClick={openModalFromTrigger(() => setVariantsOpen(true))}
          aria-haspopup="dialog"
          className={`
            absolute -bottom-2 left-1/2 -translate-x-1/2 max-w-full truncate rounded-full border
            px-1.5 py-0.5 text-[10px] font-semibold leading-tight shadow-sm transition-colors
            ${
              pickedVariant
                ? 'border-green-500 bg-green-500 text-white'
                : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
            }
          `}
        >
          {pickedVariant ? (
            // One line: a second one would grow the chip up over the name of the product. The small
            // English name (AGE-1667) gives way first, down to a letter and "…" (14px).
            <LocalizedName
              names={namesOf(pickedVariant)}
              locale={locale}
              className="flex items-baseline gap-[3px]"
              primaryClassName="shrink-0 truncate max-w-full not-last:max-w-[calc(100%-17px)]"
              secondaryClassName="min-w-[14px] truncate text-[9px] font-medium text-current"
            />
          ) : (
            t('variantsButton', { count: variants.length })
          )}
        </button>
      )}

      {/* The area of a finger inside the corner of the card, with a sign as large as the star. A
          finger opens the same menu by a long press, so there the button appears only for the focus
          of a keyboard, and a tap goes through it to the card. With large text the star of a narrow card
          grows to its left edge: there the button stands below the star, over the picture. */}
      {onAddVariant && (
        <button
          type="button"
          onClick={openModalFromTrigger(() => setActionsOpen(true))}
          aria-haspopup="dialog"
          aria-label={tOwn('menuButton', { name })}
          className="pointer-events-none absolute left-0 top-[clamp(0px,8rem-128px,1.6rem)] flex size-[44px] items-start justify-start opacity-0 focus:pointer-events-auto focus:opacity-100 pointer-fine:pointer-events-auto pointer-fine:top-0 pointer-fine:opacity-100"
        >
          <span className="flex size-[32px] items-center justify-center rounded-full bg-white text-gray-700 shadow-lg transition-all hover:bg-yellow-100">
            <Ellipsis className="size-[20px]" aria-hidden="true" />
          </span>
        </button>
      )}

      {showFavorite && (
        <button
          onClick={handleFavoriteClick}
          className={`
            absolute -top-2 -right-2 w-8 h-8 rounded-full shadow-lg
            flex items-center justify-center transition-all
            ${isFavorite ? 'bg-yellow-400 hover:bg-yellow-500 scale-110' : 'bg-white hover:bg-yellow-100'}
          `}
          title={isFavorite ? t('removeFavorite') : t('addFavorite')}
        >
          <Star
            className={`size-5 ${isFavorite ? 'fill-white text-white' : 'text-yellow-500'}`}
            aria-hidden="true"
          />
        </button>
      )}

      {actionsOpen && (
        <ProductActionsMenu
          product={product}
          isFavorite={isFavorite}
          onAddVariant={() => {
            flushSync(() => setActionsOpen(false));
            onAddVariant?.(product);
          }}
          onToggleFavorite={() => {
            setActionsOpen(false);
            onToggleFavorite(product.id);
          }}
          onClose={() => setActionsOpen(false)}
        />
      )}

      {variantsOpen && (
        <VariantMenu
          product={product}
          pickedVariantId={pickedVariant?.id ?? null}
          favoriteVariantIds={favoriteVariantIds}
          showFavorite={showFavorite}
          onPick={(variantId) => {
            onSelectVariant?.(product, variantId);
            setVariantsOpen(false);
          }}
          onToggleFavorite={handleRefusedVariant ?? onToggleVariantFavorite}
          onClose={() => setVariantsOpen(false)}
          onRename={fromVariants(onRenameVariant)}
          onDelete={fromVariants(onDeleteVariant)}
        />
      )}
    </div>
  );
}
