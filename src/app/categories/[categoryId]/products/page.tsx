'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import { useLocale, useTranslations } from 'next-intl';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { LocalizedName } from '@/components/ui/LocalizedName';
import { useLists } from '@/store/lists';
import { AccountOfferSheet } from '@/components/account/AccountOffer';
import { useShopperState } from '@/hooks/useShopperState';
import type { ProductVariant } from '@/hooks/useOwnVariantWrites';
import { useProductSelection, type Product } from '@/hooks/useProductSelection';
import FamilyNotice from '@/components/family/FamilyNotice';
import { useFamilyTarget } from '@/hooks/family/useFamilyTarget';
import ProductCard from '@/components/products/ProductCard';
import ProductSelectionBar from '@/components/products/ProductSelectionBar';
import AddProductModal from '@/components/products/AddProductModal';
import DeleteOwnVariantDialog from '@/components/products/DeleteOwnVariantDialog';
import OwnVariantForm, { type VariantParent } from '@/components/products/OwnVariantForm';
import { openModalFromTrigger } from '@/components/ui/Modal';
import LoadFailed from '@/components/ui/LoadFailed';
import { useCatalogCategories } from '@/hooks/useCatalogCategories';
import { ProductCardSkeleton } from '@/components/ui/Skeleton';
import { useOwnVariantsSwitch } from '@/providers/OwnVariantsSwitch';

/** The window of an own variant that is open: the form, or the question before a deletion. */
type OwnVariantWindow =
  | { kind: 'form'; parent: VariantParent; variant?: ProductVariant }
  | { kind: 'delete'; parent: Product; variant: ProductVariant };

function ProductsPageContent() {
  const params = useParams();
  const searchParams = useSearchParams();
  const categoryId = params.categoryId as string;
  const shopper = useShopperState();
  const { setActiveList } = useLists();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [offerOpen, setOfferOpen] = useState(false);
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const queryClient = useQueryClient();
  const tFamily = useTranslations('family');
  const familyTarget = useFamilyTarget(searchParams);
  const hasFamilyTarget = familyTarget !== null;

  // Set active list from URL parameter
  useEffect(() => {
    const listIdFromUrl = searchParams.get('listId');
    if (listIdFromUrl && !hasFamilyTarget) {
      setActiveList(listIdFromUrl);
    }
  }, [hasFamilyTarget, searchParams, setActiveList]);

  const {
    products,
    selectedProducts,
    selectedVariants,
    favoriteProducts,
    favoriteVariants,
    view,
    retry,
    adding,
    addError,
    toggleProduct,
    selectVariant,
    forgetVariant,
    toggleFavorite,
    toggleVariantFavorite,
    addToList,
    saveSelectionForLogin,
  } = useProductSelection(categoryId, familyTarget);

  // Without products the name comes from the categories: a category without products, or one that
  // failed to load, still has its own.
  const needsCategory = view !== 'loading' && products.length === 0;
  const categoriesQuery = useCatalogCategories({ enabled: needsCategory });
  const category =
    products[0]?.category ??
    (needsCategory ? categoriesQuery.data?.find(({ id }) => id === categoryId) : undefined);
  const categoryName = category ? localizedName(category, locale) : '';
  const isAuthenticated = shopper === 'guest' || shopper === 'account';
  // Favourites and own products are personal: a family list takes neither.
  const canCreate = shopper === 'account' && !familyTarget;
  const canCreateVariant = useOwnVariantsSwitch() && canCreate;

  const router = useRouter();
  const addOwnButton = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [ownVariant, setOwnVariant] = useState<OwnVariantWindow | null>(null);
  const [variantGone, setVariantGone] = useState(false);
  const openVariantForm = (parent: VariantParent, variant?: ProductVariant) =>
    setOwnVariant({ kind: 'form', parent, variant });

  const closeOwnVariant = () => {
    const productId = ownVariant?.parent.id;
    // The window gives the focus back to what opened it. That may have gone meanwhile.
    flushSync(() => setOwnVariant(null));
    if (!document.activeElement || document.activeElement === document.body) {
      const cards = grid.current?.querySelectorAll<HTMLElement>('[data-product-id]') ?? [];
      const card = [...cards].find((one) => one.dataset.productId === productId);
      (card ?? addOwnButton.current)?.focus({ preventScroll: true });
    }
    if (variantGone) {
      // The page brings the switch as it is now. Not while the form is open: a page of a newer
      // deployment is loaded anew, and the typed name would be lost.
      setVariantGone(false);
      router.refresh();
    }
  };
  // Nothing to mark when nothing can be added; a signed-out person marks first and then signs in.
  const closed =
    familyTarget?.canAdd === false && (isAuthenticated || familyTarget.refusal !== 'guest');

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6 px-[min(1.5rem,24px)] pb-32">
      <div className="@container max-w-4xl mx-auto">
        <div className="text-center mb-6">
          {/* One line: the small category icon sits beside the single-name heading. */}
          <h1
            className="flex items-center justify-center gap-2 mb-2 text-gray-900"
            title={categoryName || undefined}
          >
            {category ? (
              <>
                <CategoryIcon
                  category={category}
                  label=""
                  size={28}
                  imageClassName="w-7 h-7 object-contain shrink-0"
                  fallbackClassName="h-7 w-7 shrink-0"
                />
                <LocalizedName
                  names={namesOf(category)}
                  locale={locale}
                  primaryOnly
                  className="truncate text-xl sm:text-2xl font-bold"
                />
              </>
            ) : (
              <span className="text-xl font-bold">
                {view === 'loading' ? tCommon('loading') : t('productsState.title')}
              </span>
            )}
          </h1>

          {familyTarget && !familyTarget.refusal && (
            <p className="text-sm text-gray-700">{tFamily('list.addingTo')}</p>
          )}
          {canCreate && (
            <button
              ref={addOwnButton}
              onClick={openModalFromTrigger(() => setIsModalOpen(true))}
              className="mt-4 bg-gradient-to-r from-purple-500 to-indigo-600 hover:from-purple-600 hover:to-indigo-700 text-white px-6 py-2 rounded-lg font-semibold transition-all flex items-center gap-2 mx-auto @max-[15rem]:flex-col @max-[15rem]:px-2 @max-[15rem]:wrap-anywhere"
            >
              <span className="text-xl">+</span>
              <span>{t('products.addOwn')}</span>
            </button>
          )}
        </div>

        {familyTarget?.refusal && !addError && (
          <div className="mb-6">
            <FamilyNotice catalogue>{tFamily(`errors.${familyTarget.refusal}`)}</FamilyNotice>
          </div>
        )}
        {view === 'failed' && <LoadFailed onRetry={retry} />}
        {view === 'ready' && products.length === 0 && (
          <p className="rounded-2xl bg-white p-8 text-center text-gray-700 shadow-md">
            {t('productsState.empty')}
          </p>
        )}
        <div
          ref={grid}
          data-testid="products-grid"
          className="grid grid-cols-3 @max-[15rem]:grid-cols-2 @max-[14rem]:grid-cols-1 md:grid-cols-4 lg:grid-cols-5 gap-3 md:gap-4"
        >
          {view === 'loading'
            ? Array.from({ length: 12 }).map((_, i) => <ProductCardSkeleton key={i} />)
            : !closed &&
              products.map((product) => (
                <ProductCard
                  key={product.id}
                  product={product}
                  isSelected={selectedProducts.has(product.id)}
                  selectedVariantId={selectedVariants[product.id]}
                  isFavorite={favoriteProducts.has(product.id)}
                  favoriteVariantIds={favoriteVariants}
                  showFavorite={isAuthenticated && !familyTarget}
                  onFavoriteRefused={shopper === 'guest' ? () => setOfferOpen(true) : undefined}
                  onToggle={toggleProduct}
                  onSelectVariant={selectVariant}
                  onToggleFavorite={toggleFavorite}
                  onToggleVariantFavorite={toggleVariantFavorite}
                  onAddVariant={canCreateVariant ? openVariantForm : undefined}
                  onRenameVariant={canCreateVariant ? openVariantForm : undefined}
                  onDeleteVariant={
                    canCreate
                      ? (parent, variant) => setOwnVariant({ kind: 'delete', parent, variant })
                      : undefined
                  }
                />
              ))}
        </div>

        <div className="text-center mt-8">
          <Link
            href={`/categories${familyTarget?.query ?? ''}`}
            className="text-blue-600 hover:text-blue-800 underline"
          >
            ← {t('shared.backToCategories')}
          </Link>
        </div>
      </div>

      <ProductSelectionBar
        count={closed ? 0 : selectedProducts.size}
        adding={adding}
        error={addError}
        isAuthenticated={isAuthenticated}
        onAddToList={addToList}
        onBeforeLogin={saveSelectionForLogin}
      />

      {offerOpen && shopper === 'guest' && (
        <AccountOfferSheet
          reason="favorites"
          onBeforeLeave={saveSelectionForLogin}
          onClose={() => setOfferOpen(false)}
        />
      )}

      {category && canCreate && (
        <AddProductModal
          categoryId={categoryId}
          categoryName={categoryName}
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          onSuccess={() => {
            queryClient.invalidateQueries({ queryKey: queryKeys.categoryProducts(categoryId) });
          }}
          onPickParent={canCreateVariant ? openVariantForm : undefined}
        />
      )}

      {canCreate && ownVariant?.kind === 'form' && (
        <OwnVariantForm
          parent={ownVariant.parent}
          variant={ownVariant.variant}
          onGone={() => {
            setVariantGone(true);
            if (ownVariant.variant) forgetVariant(ownVariant.variant.id);
          }}
          onClose={closeOwnVariant}
        />
      )}
      {canCreate && ownVariant?.kind === 'delete' && (
        <DeleteOwnVariantDialog
          product={ownVariant.parent}
          variant={ownVariant.variant}
          onClose={(deleted) => {
            if (deleted) forgetVariant(ownVariant.variant.id);
            closeOwnVariant();
          }}
        />
      )}
    </div>
  );
}

export default function ProductsPage() {
  const t = useTranslations('common');

  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6 flex items-center justify-center">
          <div className="text-2xl">{t('loading')}</div>
        </div>
      }
    >
      <ProductsPageContent />
    </Suspense>
  );
}
