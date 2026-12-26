'use client';

import { Star } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import type { Product } from '@/hooks/useProductSelection';
import { localizedName, namePair, namesOf } from '@/lib/catalog-name';
import { productImageUrl } from '@/lib/product-image';
import { productNameClassName } from './product-name';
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
}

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
}: VariantMenuProps) {
  const t = useTranslations('catalog.shared');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const productName = localizedName(product, locale);
  const productImage = productImageUrl(product, locale);

  return (
    <Modal
      label={t('variantsTitle', { name: productName })}
      onClose={onClose}
      sheet
      className="sm:max-w-md"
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
        <div className="grid grid-cols-3 gap-3">
          {(product.variants ?? []).map((variant) => {
            const name = localizedName(variant, locale);
            const hasSecondary = namePair(namesOf(variant), locale).secondary !== undefined;
            // A variant without a picture of its own shows the product's.
            const variantImage = productImageUrl(
              {
                imageUrl: variant.imageUrl ?? null,
                imageTextLocale: variant.imageTextLocale,
                localizedImages: variant.localizedImages,
              },
              locale
            );
            const image = variantImage || productImage;
            const picked = variant.id === pickedVariantId;
            const starred = favoriteVariantIds?.has(variant.id) ?? false;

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
                  <div className="mx-auto mb-1 flex h-12 w-12 items-center justify-center overflow-hidden">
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
                    className={`
                      absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full
                      shadow-lg transition-all
                      ${starred ? 'bg-yellow-400 hover:bg-yellow-500' : 'bg-white hover:bg-yellow-100'}
                    `}
                  >
                    <Star
                      className={`size-4 ${starred ? 'fill-white text-white' : 'text-yellow-500'}`}
                      aria-hidden="true"
                    />
                  </button>
                )}
              </div>
            );
          })}
        </div>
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
