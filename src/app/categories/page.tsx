'use client';

import { Suspense, useEffect } from 'react';
import Link from 'next/link';
import { Grid, Star } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useLists } from '@/store/lists';
import ProductSearch from '@/components/ProductSearch';
import FamilyProductSearch from '@/components/family/FamilyProductSearch';
import FamilyNotice from '@/components/family/FamilyNotice';
import { useFamilyTarget } from '@/hooks/family/useFamilyTarget';
import { CategoryCardSkeleton } from '@/components/ui/Skeleton';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import { useShopperState } from '@/hooks/useShopperState';
import { useCatalogCategories, type CatalogCategory } from '@/hooks/useCatalogCategories';
import { useQueryView } from '@/hooks/useQueryView';
import { queryKeys } from '@/lib/query-keys';
import LoadFailed from '@/components/ui/LoadFailed';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { LocalizedName } from '@/components/ui/LocalizedName';

function CategoriesPageContent() {
  const shopper = useShopperState();
  const searchParams = useSearchParams();
  const { setActiveList } = useLists();
  const t = useTranslations('catalog');
  const tFamily = useTranslations('family');
  const locale = useLocale();
  const familyTarget = useFamilyTarget(searchParams);
  const hasFamilyTarget = familyTarget !== null;

  // Set active list from URL parameter
  useEffect(() => {
    const listIdFromUrl = searchParams.get('listId');
    if (listIdFromUrl && !hasFamilyTarget) {
      setActiveList(listIdFromUrl);
    }
  }, [hasFamilyTarget, searchParams, setActiveList]);

  const query = useCatalogCategories();
  const categories = query.data ?? [];
  const view = useQueryView(query, queryKeys.categories(), { empty: categories.length === 0 });

  // Prepare categories list with Favorites as first item (a guest finds the offer of an account there)
  const displayCategories: CatalogCategory[] =
    (shopper === 'guest' || shopper === 'account') && !familyTarget
      ? [
          {
            id: 'favorites',
            name: t('categories.favorites'),
            nameEn: t('categories.favorites'),
            nameEs: t('categories.favorites'),
            emoji: '',
            isCustom: false,
            imageUrl: null,
            order: -1,
          },
          ...categories,
        ]
      : categories;

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6">
      <div className="max-w-4xl mx-auto">
        {/* Header */}
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold mb-2 text-gray-900">
            <Grid className="mr-2 inline-block size-9 align-[-0.12em]" aria-hidden="true" />
            {t('categories.title')}
          </h1>
          <p className="text-gray-700 mb-6">{t('categories.subtitle')}</p>

          {/* Search */}
          {familyTarget?.refusal ? (
            <FamilyNotice catalogue>{tFamily(`errors.${familyTarget.refusal}`)}</FamilyNotice>
          ) : familyTarget ? (
            <>
              <p className="mb-3 text-sm text-gray-700">{tFamily('list.addingTo')}</p>
              <FamilyProductSearch
                listId={familyTarget.listId}
                membership={familyTarget.membership}
              />
            </>
          ) : (
            <ProductSearch />
          )}
        </div>

        {/* Categories Grid */}
        {view === 'failed' ? (
          <LoadFailed onRetry={query.refetch} />
        ) : (
          <div
            data-testid="categories-grid"
            className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4"
          >
            {view === 'loading'
              ? Array.from({ length: 8 }).map((_, i) => <CategoryCardSkeleton key={i} />)
              : displayCategories.map((category) => {
                  const listIdParam = searchParams.get('listId');
                  const listQuery = familyTarget
                    ? familyTarget.query
                    : listIdParam
                      ? `?listId=${listIdParam}`
                      : '';
                  const categoryName = localizedName(category, locale);
                  return (
                    <Link
                      key={category.id}
                      href={
                        category.id === 'favorites'
                          ? `/categories/favorites${listQuery}`
                          : `/categories/${category.id}/products${listQuery}`
                      }
                      data-testid="category-link"
                      className="bg-white rounded-2xl p-2.5 shadow-lg hover:shadow-xl transition-all hover:scale-105 cursor-pointer h-[198px] md:h-[172px]"
                    >
                      <div className="text-center h-full flex flex-col">
                        <div className="h-28 md:h-[88px] flex items-center justify-center">
                          <CategoryIcon
                            category={category}
                            label={categoryName}
                            size={96}
                            imageClassName="max-h-24 max-w-24 md:max-h-20 md:max-w-20 object-contain"
                            fallbackClassName="size-24 md:size-20"
                            icon={category.id === 'favorites' ? Star : undefined}
                          />
                        </div>

                        <div className="mt-auto -translate-y-1">
                          <h3 className="h-10 mb-0 text-base font-semibold leading-[1.1] text-gray-900 flex items-center justify-center">
                            <LocalizedName
                              names={namesOf(category)}
                              locale={locale}
                              primaryOnly
                              className="text-center"
                              primaryClassName="text-base font-semibold leading-[1.1] text-gray-900"
                            />
                          </h3>
                          {category._count && (
                            <p className="text-sm text-gray-600 h-5 flex items-center justify-center">
                              {t('shared.productCount', { count: category._count.products })}
                            </p>
                          )}
                        </div>
                      </div>
                    </Link>
                  );
                })}
          </div>
        )}

        {/* Navigation */}
        <div className="hidden sm:flex items-center justify-center gap-6 mt-8">
          <Link href="/history" className="text-blue-600 hover:text-blue-800 underline">
            {t('categories.historyLink')}
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function CategoriesPage() {
  const t = useTranslations('common');

  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6 flex items-center justify-center">
          <div className="text-2xl">{t('loading')}</div>
        </div>
      }
    >
      <CategoriesPageContent />
    </Suspense>
  );
}
