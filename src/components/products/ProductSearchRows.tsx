'use client';

import { Loader2, Trash2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import { LocalizedName, VariantSuffix } from '@/components/ui/LocalizedName';
import { openModalFromTrigger } from '@/components/ui/Modal';
import { ProductImage } from '@/components/ui/ProductImage';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { cardId, cardImageUrl, cardName, type ProductCard } from '@/lib/product-card';

interface ProductSearchRowsProps {
  products: ProductCard[];
  adding: boolean;
  /** The variant chosen in the row of a product. */
  selectedVariants: Record<string, string | null>;
  onSelectVariant: (productId: string, variantId: string | null) => void;
  onAdd: (product: ProductCard) => void;
  /** Given in the search of a family list; only the products of the family have the button. */
  onDelete?: (product: ProductCard) => void;
}

/** What a search found, of a personal list and of a list of the family. A press adds the row. */
export function ProductSearchRows({
  products,
  adding,
  selectedVariants,
  onSelectVariant,
  onAdd,
  onDelete,
}: ProductSearchRowsProps) {
  const t = useTranslations('catalog.shared');
  const tFamily = useTranslations('family.product');
  const locale = useLocale();

  return (
    <div className="py-2">
      {products.map((product) => {
        const name = cardName(product, locale);
        const imageUrl = cardImageUrl(product, locale);
        const deletable = Boolean(onDelete && product.ofFamily);
        const row = (
          <button
            key={cardId(product)}
            onClick={() => onAdd(product)}
            disabled={adding}
            className={`${deletable ? 'min-w-0 flex-[1_1_11rem] flex-wrap' : 'w-full'} px-4 py-3 hover:bg-gray-100 flex items-center gap-3 transition-colors disabled:opacity-50 disabled:cursor-not-allowed`}
          >
            <ProductImage src={imageUrl} alt={name} size={48} className="h-12 w-12" />
            <div className={`text-left ${deletable ? 'min-w-0 flex-[1_1_4.5rem]' : 'flex-1'}`}>
              <LocalizedName
                names={namesOf(product)}
                locale={locale}
                primaryClassName="font-medium text-gray-900"
                suffix={
                  product.matchedVariant && (
                    <VariantSuffix names={namesOf(product.matchedVariant)} locale={locale} />
                  )
                }
              />
              <p className="text-sm text-gray-500 flex items-center gap-1">
                <CategoryIcon
                  category={product.category}
                  label=""
                  size={20}
                  imageClassName="w-5 h-5 object-contain inline-block shrink-0"
                  fallbackClassName="h-5 w-5 shrink-0 rounded-md"
                />
                <LocalizedName names={namesOf(product.category)} locale={locale} primaryOnly />
              </p>
              {!product.matchedVariant && product.variants.length > 0 && (
                <div className="mt-2">
                  <select
                    value={selectedVariants[product.id] || ''}
                    onChange={(event) => {
                      event.stopPropagation();
                      onSelectVariant(product.id, event.target.value || null);
                    }}
                    onClick={(event) => event.stopPropagation()}
                    className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-900"
                  >
                    <option value="">{t('noVariant')}</option>
                    {product.variants.map((variant) => (
                      <option key={variant.id} value={variant.id}>
                        {localizedName(variant, locale)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            <span className="text-green-600 font-semibold">
              {adding ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : '+'}
            </span>
          </button>
        );
        if (!onDelete || !deletable) return row;
        // Beside the row and not in it: a press of it adds nothing. Large text puts it below.
        return (
          <div
            key={cardId(product)}
            className="flex flex-wrap items-center justify-end pr-1.5 wrap-anywhere"
          >
            {row}
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={tFamily('delete', { name })}
              onClick={openModalFromTrigger(() => onDelete(product))}
              className="group/delete flex size-[44px] shrink-0 items-center justify-center rounded-full focus-visible:outline-none"
            >
              <span className="flex size-8 items-center justify-center rounded-full bg-rose-50 text-rose-500 transition-colors group-hover/delete:bg-rose-500 group-hover/delete:text-white group-focus-visible/delete:ring-2 group-focus-visible/delete:ring-rose-500 group-focus-visible/delete:ring-offset-2">
                <Trash2 size={16} aria-hidden="true" />
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
