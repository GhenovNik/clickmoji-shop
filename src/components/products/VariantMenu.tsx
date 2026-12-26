'use client';

import { Star } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import type { ProductVariant } from '@/hooks/useOwnVariantWrites';
import type { Product } from '@/hooks/useProductSelection';
import { localizedName, namePair, namesOf } from '@/lib/catalog-name';
import { variantImageUrl } from '@/lib/product-image';
import { productNameClassName } from './product-name';
import { cn } from '@/lib/utils';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { ProductImage } from '@/components/ui/ProductImage';
import { LocalizedName } from '@/components/ui/LocalizedName';

interface VariantMenuProps {
  product: Product;
  pickedVariantId: string | null;
  favoriteVariantIds?: ReadonlySet<string>;
  showFavorite: boolean;
  onPick: (variantId: string) => void;
  onToggleFavorite?: (variantId: string) => void;
  onClose: () => void;
  /** Given while an own variant may be renamed. */
  onRename?: (variant: ProductVariant) => void;
  onDelete?: (variant: ProductVariant) => void;
}

const ownButton =
  'min-h-[44px] min-w-[44px] rounded-xl py-2 pr-6 text-left font-medium transition-colors focus-visible:outline-2';

// The variants of one product (Honeycrisp for an apple). A bottom sheet on a phone, a dialog on
// a wider screen. Picking a variant adds the product with it; a starred variant becomes a card
// of its own among the favorites.
export default function VariantMenu({
  product,
  pickedVariantId,
  favoriteVariantIds,
  showFavorite,
  onPick,
  onToggleFavorite,
  onClose,
  onRename,
  onDelete,
}: VariantMenuProps) {
  const t = useTranslations('catalog.shared');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const tOwn = useTranslations('catalog.ownVariants');
  const productName = localizedName(product, locale);
  const ownVariants = onDelete ? (product.variants ?? []).filter(({ isOwn }) => isOwn) : [];

  return (
    <Modal
      label={t('variantsTitle', { name: productName })}
      onClose={onClose}
      sheet
      className={cn('sm:max-w-md', ownVariants.length > 0 && 'modal-panel-large-text')}
    >
      <div className="modal-header flex items-center justify-between">
        <h2 className="min-w-0 break-words text-lg font-bold text-gray-900">
          {t('variantsTitle', { name: productName })}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={tCommon('close')}
          // The area of a finger; the margins give back the room, so the sign and the header stay.
          className="-my-2 -mr-[15px] flex h-11 w-11 shrink-0 items-center justify-center text-gray-400 hover:text-gray-600 text-2xl leading-none"
        >
          ×
        </button>
      </div>

      <ModalBody>
        <div
          className={cn(
            'grid grid-cols-3 gap-3',
            // Large names hang out of their cards: the stars of the next row stay below them.
            ownVariants.length > 0 && 'gap-y-[calc(2.75rem-32px)]'
          )}
        >
          {(product.variants ?? []).map((variant) => {
            const name = localizedName(variant, locale);
            const hasSecondary = namePair(namesOf(variant), locale).secondary !== undefined;
            const image = variantImageUrl(product, variant, locale);
            const picked = variant.id === pickedVariantId;
            const starred = favoriteVariantIds?.has(variant.id) ?? false;
            const sign = cn(
              'flex h-7 w-7 items-center justify-center rounded-full shadow-lg transition-all',
              starred
                ? 'bg-yellow-400 group-hover:bg-yellow-500 hover:bg-yellow-500'
                : 'bg-white group-hover:bg-yellow-100 hover:bg-yellow-100'
            );
            const star = (
              <Star
                className={`size-4 ${starred ? 'fill-white text-white' : 'text-yellow-500'}`}
                aria-hidden="true"
              />
            );

            return (
              <div key={variant.id} className="relative">
                <button
                  type="button"
                  data-testid="variant-card"
                  aria-pressed={picked}
                  onClick={() => onPick(variant.id)}
                  className={`
                    h-[116px] w-full rounded-2xl bg-white px-1.5 py-2.5 shadow-md transition-all
                    ${picked ? 'ring-4 ring-green-500' : 'ring-1 ring-gray-100 hover:shadow-lg'}
                  `}
                >
                  <div
                    className={cn(
                      'mx-auto mb-1 flex h-12 w-12 items-center justify-center overflow-hidden',
                      ownVariants.length > 0 && 'max-w-full'
                    )}
                  >
                    <ProductImage src={image} alt={name} size={48} className="h-12 w-12" />
                  </div>
                  <div className="flex h-[44px] items-center justify-center">
                    <LocalizedName
                      names={namesOf(variant)}
                      locale={locale}
                      className="text-center"
                      primaryClassName={productNameClassName(name, hasSecondary)}
                      secondaryClassName="truncate"
                    />
                  </div>
                </button>

                {showFavorite && onToggleFavorite && (
                  <button
                    type="button"
                    onClick={() => onToggleFavorite(variant.id)}
                    title={starred ? t('removeFavorite') : t('addFavorite')}
                    className={
                      variant.isOwn
                        ? // The area of a finger around the same sign. It ends with the gap, so it takes
                          // nothing from the next card.
                          'group absolute -right-[calc(0.5rem+4px)] -top-[calc(0.5rem+4px)] flex min-h-[44px] min-w-[44px] items-start justify-end p-[4px]'
                        : `absolute -right-2 -top-2 min-h-0! min-w-0! ${sign}`
                    }
                  >
                    {variant.isOwn ? <span className={sign}>{star}</span> : star}
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {ownVariants.length > 0 && (
          <section aria-labelledby="own-variants" className="mt-5">
            <h3 id="own-variants" className="text-sm font-medium text-gray-700">
              {tOwn('mine')}
            </h3>
            <ul className="divide-y">
              {ownVariants.map((variant) => {
                const name = localizedName(variant, locale);
                return (
                  <li key={variant.id} className="flex flex-wrap py-2">
                    <LocalizedName
                      names={namesOf(variant)}
                      locale={locale}
                      className="basis-full"
                      primaryClassName="block wrap-long-words font-medium text-gray-900"
                    />
                    {onRename && (
                      <button
                        type="button"
                        aria-label={tOwn('renameNamed', { name })}
                        onClick={() => onRename(variant)}
                        className={`${ownButton} text-gray-700 hover:text-gray-900`}
                      >
                        {tOwn('rename')}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={tOwn('deleteNamed', { name })}
                      onClick={() => onDelete?.(variant)}
                      className={`${ownButton} text-red-700 hover:text-red-800`}
                    >
                      {tCommon('delete')}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </ModalBody>
      <ModalFooter>
        <button
          type="button"
          onClick={onClose}
          className="w-full rounded-xl border px-4 py-3 font-semibold text-gray-700 hover:bg-gray-50"
        >
          {tCommon('cancel')}
        </button>
      </ModalFooter>
    </Modal>
  );
}
