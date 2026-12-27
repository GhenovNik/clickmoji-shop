'use client';

import { Star } from 'lucide-react';
import { Suspense, useEffect } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useLists } from '@/store/lists';
import { AccountOfferCard } from '@/components/account/AccountOffer';
import { useShopperState } from '@/hooks/useShopperState';
import { useFavorites } from '@/hooks/useFavorites';
import { useFamilyTarget } from '@/hooks/family/useFamilyTarget';
import FamilyNotice from '@/components/family/FamilyNotice';
import FavoriteCard from '@/components/favorites/FavoriteCard';
import ProductSelectionBar from '@/components/products/ProductSelectionBar';
import LoadFailed from '@/components/ui/LoadFailed';
import { favoriteKey } from '@/lib/favorites';

function FavoritesPageContent() {
  const shopper = useShopperState();
  const searchParams = useSearchParams();
  const { setActiveList } = useLists();
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const tFamily = useTranslations('family.errors');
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
    favorites,
    selectedProducts,
    view,
    retry,
    adding,
    addError,
    toggleProduct,
    removeFromFavorites,
    addToList,
  } = useFavorites();

  // Favourites are personal: no link leads here with a family list, and a typed address adds nothing.
  if (familyTarget) {
    return <FamilyNotice catalogue>{tFamily(familyTarget.refusal ?? 'notFound')}</FamilyNotice>;
  }

  if (shopper === 'loading' || (shopper === 'account' && view === 'loading')) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-2xl">{tCommon('loading')}</div>
      </div>
    );
  }

  if (shopper === 'visitor') {
    return null;
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6 px-[min(1.5rem,24px)] pb-32">
      <div className="@container max-w-4xl mx-auto">
        <div className="text-center mb-8">
          <Star
            className="mx-auto mb-2 size-14 fill-yellow-400 text-yellow-500"
            aria-hidden="true"
          />
          <h1 className="text-4xl @max-[15rem]:text-[length:16cqi] font-bold mb-2 text-gray-900">
            {t('favoritesPage.title')}
          </h1>
          <p className="text-gray-700">{t('favoritesPage.subtitle')}</p>
        </div>

        {shopper === 'guest' ? (
          <AccountOfferCard reason="favorites" className="mx-auto max-w-[480px]" />
        ) : view === 'failed' ? (
          <LoadFailed onRetry={retry} />
        ) : favorites.length === 0 ? (
          <div className="text-center py-12 bg-white rounded-2xl shadow-md">
            <div className="text-4xl mb-4">☆</div>
            <p className="text-gray-600 mb-2">{t('favoritesPage.emptyTitle')}</p>
            <p className="text-sm text-gray-500">{t('favoritesPage.emptyHint')}</p>
          </div>
        ) : (
          <div className="grid grid-cols-3 @max-[15rem]:grid-cols-2 @max-[14rem]:grid-cols-1 md:grid-cols-4 lg:grid-cols-5 gap-3 md:gap-4">
            {favorites.map((favorite) => (
              <FavoriteCard
                key={favorite.id}
                favorite={favorite}
                isSelected={selectedProducts.has(favoriteKey(favorite))}
                onToggle={toggleProduct}
                onRemove={removeFromFavorites}
              />
            ))}
          </div>
        )}

        <div className="text-center mt-8">
          <Link href="/categories" className="text-blue-600 hover:text-blue-800 underline">
            ← {t('shared.backToCategories')}
          </Link>
        </div>
      </div>

      <ProductSelectionBar
        count={selectedProducts.size}
        adding={adding}
        error={addError}
        isAuthenticated={true}
        onAddToList={addToList}
      />
    </div>
  );
}

export default function FavoritesPage() {
  const t = useTranslations('common');

  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6 flex items-center justify-center">
          <div className="text-2xl">{t('loading')}</div>
        </div>
      }
    >
      <FavoritesPageContent />
    </Suspense>
  );
}
