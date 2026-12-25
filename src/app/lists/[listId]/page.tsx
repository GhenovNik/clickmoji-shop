'use client';

import { use, useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ShoppingCart, ClipboardList } from 'lucide-react';
import { useLists } from '@/store/lists';
import { useShopperState } from '@/hooks/useShopperState';
import { useShoppingListItems } from '@/hooks/useShoppingListItems';
import { useShoppingListFocus } from '@/hooks/useShoppingListFocus';
import { useShoppingListPresentation } from '@/hooks/useShoppingListPresentation';
import ShoppingSections from '@/components/shopping/ShoppingSections';
import ShoppingListEmptyState from '@/components/shopping/ShoppingListEmptyState';
import ProductSearch from '@/components/ProductSearch';
import ImportListModal from '@/components/shopping/ImportListModal';
import { shortenListName } from '@/lib/list-name';
import LoadFailed from '@/components/ui/LoadFailed';
import { openModalFromTrigger } from '@/components/ui/Modal';

export default function ShoppingListPage({ params }: { params: Promise<{ listId: string }> }) {
  const router = useRouter();
  const { data: session, status } = useSession();
  const { setActiveList } = useLists();
  const { listId } = use(params);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const shopper = useShopperState();
  // POST /api/lists/import-text needs an account, and so does the history that shows a completed
  // purchase: a guest has no import and stays on the emptied list.
  const canImportFromText = shopper === 'account';
  const t = useTranslations('lists');
  const tFinished = useTranslations('guest.finished');
  const tCommon = useTranslations('common');
  const focus = useShoppingListFocus();
  const presentation = useShoppingListPresentation();

  const {
    list,
    items,
    view: listView,
    retry,
    togglePurchased,
    removeItem,
    updateNote,
    clearAll,
    completeList,
    isItemBusy,
    isPurchaseDisabled,
    isListBusy,
    isCompleteDisabled,
    purchaseFinished,
  } = useShoppingListItems(listId, status === 'authenticated' && !!session?.user?.id, {
    stayAfterComplete: shopper === 'guest',
  });

  useEffect(() => {
    if (status === 'loading') {
      return;
    }

    if (!session?.user) {
      router.push('/login');
      return;
    }

    if (!listId) return;
    setActiveList(listId);
  }, [session, status, router, listId, setActiveList]);

  const loadingScreen = (
    <div className="min-h-screen flex items-center justify-center">
      <div className="text-2xl">{tCommon('loading')}</div>
    </div>
  );

  if (status === 'loading' || !session?.user) return loadingScreen;

  const pendingItems = items.filter((item) => !item.isPurchased);
  const purchasedItems = items.filter((item) => item.isPurchased);

  return (
    <>
      {listView === 'loading' ? (
        loadingScreen
      ) : listView === 'failed' ? (
        <div className="mx-auto max-w-2xl space-y-6 py-6">
          <Link href="/lists" className="text-blue-600 hover:text-blue-800 font-medium">
            ← {t('listPage.backToLists')}
          </Link>
          <LoadFailed onRetry={retry} />
        </div>
      ) : items.length === 0 ? (
        <ShoppingListEmptyState
          listName={list?.name || t('listPage.listFallback')}
          onImport={() => setIsImportModalOpen(true)}
          showImport={canImportFromText}
          finished={
            purchaseFinished
              ? {
                  title: tFinished('title'),
                  subtitle: tFinished('subtitle', {
                    listName: shortenListName(list?.name || t('listPage.listFallback')),
                  }),
                }
              : undefined
          }
        />
      ) : (
        <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 -mx-4 sm:mx-0 px-3 py-2 sm:p-5 pb-24 rounded-2xl">
          <div className="max-w-2xl mx-auto">
            <div className="mb-3 hidden sm:flex items-center justify-between gap-4">
              <Link
                href="/lists"
                className="inline-flex items-center gap-2 text-blue-600 hover:text-blue-800 font-medium"
              >
                <span>←</span>
                <span>{t('listPage.backToLists')}</span>
              </Link>
            </div>

            <div className="mb-2">
              <div className="flex items-center justify-between gap-2">
                <h1 className="flex min-w-0 items-center gap-2 text-xl sm:text-3xl font-bold text-gray-900">
                  <ShoppingCart className="size-6 sm:size-8 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">
                    {list?.name || t('listPage.listFallback')}
                  </span>
                </h1>
                <p className="shrink-0 rounded-full bg-blue-100 px-2.5 py-1 text-xs font-medium text-gray-700">
                  {t('listPage.itemsLeft', { count: pendingItems.length })}
                </p>
              </div>
              <p
                className="text-[10px] leading-3 sm:text-xs text-gray-500 truncate mt-1 mb-2"
                title={t('listPage.duplicateHint')}
              >
                {t('listPage.duplicateHint')}
              </p>

              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <ProductSearch compact />
                </div>

                {canImportFromText && (
                  <button
                    type="button"
                    onClick={openModalFromTrigger(() => setIsImportModalOpen(true))}
                    className="shrink-0 w-28 sm:w-auto min-h-11 bg-gradient-to-r from-green-500 to-teal-600 hover:from-green-600 hover:to-teal-700 text-white px-2 sm:px-4 py-1 rounded-xl text-xs sm:text-sm font-semibold transition-all flex items-center justify-center gap-1"
                  >
                    <ClipboardList className="size-4 shrink-0" aria-hidden="true" />
                    <span>{t('listPage.importFromText')}</span>
                  </button>
                )}
              </div>
            </div>

            <ShoppingSections
              listId={listId}
              items={items}
              presentation={presentation}
              focus={focus}
              onToggle={togglePurchased}
              onRemove={removeItem}
              onUpdateNote={updateNote}
              isItemBusy={isItemBusy}
              isPurchaseDisabled={isPurchaseDisabled}
            />

            {pendingItems.length === 0 && purchasedItems.length > 0 && (
              <div className="mb-6">
                <button
                  onClick={completeList}
                  disabled={isCompleteDisabled}
                  className="w-full bg-green-600 hover:bg-green-700 text-white px-8 py-4 rounded-xl font-bold text-lg transition-colors shadow-lg disabled:opacity-60 disabled:cursor-wait"
                >
                  {t('listPage.completePurchase')}
                </button>
                <p className="text-center text-sm text-gray-600 mt-2">
                  {t('listPage.completeHint')}
                </p>
              </div>
            )}

            <div className="space-y-4">
              <div className="flex gap-3">
                <Link
                  href={`/categories?listId=${listId}`}
                  className="flex-1 bg-blue-600 hover:bg-blue-700 text-white px-2 py-3 rounded-xl text-sm font-semibold text-center transition-colors"
                >
                  {t('listPage.addProducts')}
                </Link>
                {items.length > 0 && (
                  <button
                    onClick={clearAll}
                    disabled={isListBusy}
                    className="flex-1 bg-red-500 hover:bg-red-600 text-white px-2 py-3 rounded-xl text-sm font-semibold transition-colors disabled:opacity-60 disabled:cursor-wait"
                  >
                    {t('listPage.clearAll')}
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-center mt-3">
              <Link href="/history" className="text-sm text-blue-600 hover:text-blue-800 underline">
                {t('listPage.history')}
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Outside the states above: its report must survive the refresh its own import causes. */}
      {canImportFromText && (
        <ImportListModal
          listId={listId}
          isOpen={isImportModalOpen}
          onClose={() => setIsImportModalOpen(false)}
          onSuccess={() => {
            // Refresh will happen automatically after modal closes
          }}
        />
      )}
    </>
  );
}
