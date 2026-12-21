'use client';

import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useQuery } from '@tanstack/react-query';
import { Search, X } from 'lucide-react';
import { queryKeys } from '@/lib/query-keys';
import { useRestoreHistory } from '@/hooks/useListMutations';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { ProductPlaceholder } from '@/components/ui/ProductPlaceholder';
import { LocalizedName } from '@/components/ui/LocalizedName';
import { productImageUrl, type ProductPicture } from '@/lib/product-image';
import { openModalFromTrigger } from '@/components/ui/Modal';
import DeleteHistoryDialog from './DeleteHistoryDialog';

type HistoryItem = {
  id: string;
  productId: string | null;
  variantId: string | null;
  productName: string;
  productNameEn?: string | null;
  productImageUrl: string | null;
  imageTextLocale?: string | null;
  localizedImages?: unknown;
  categoryName: string;
  categoryNameEn?: string | null;
  isCustom: boolean;
  variantName: string | null;
  variantNameEn?: string | null;
  variantPicture?: ProductPicture | null;
  note: string | null;
  isPurchased: boolean;
  addedAt: string;
};

type HistoryList = {
  id: string;
  listName?: string | null;
  completedAt: string;
  items: HistoryItem[];
};

const fetchHistory = async (): Promise<HistoryList[]> => {
  const res = await fetch('/api/history');
  if (!res.ok) throw new Error('Failed to fetch history');
  return res.json();
};

// Filter whole lists: restoring a match always restores the original snapshot.
function matchesHistory(list: HistoryList, term: string) {
  const matches = (value?: string | null) => value?.toLowerCase().includes(term);
  return (
    matches(list.listName) ||
    list.items.some(
      (item) =>
        matches(item.productName) ||
        matches(item.productNameEn) ||
        matches(item.variantName) ||
        matches(item.variantNameEn) ||
        matches(item.note)
    )
  );
}

export default function HistoryPage() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [deleting, setDeleting] = useState<{ id: string; title: string } | null>(null);
  const [restoreFailedId, setRestoreFailedId] = useState<string | null>(null);
  const restoreMutation = useRestoreHistory();
  const restoring = restoreMutation.isPending;
  const t = useTranslations('history');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const locale = useLocale();

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/login');
    }
  }, [status, router]);

  const {
    data: history,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: queryKeys.history(),
    queryFn: fetchHistory,
    enabled: !!session?.user,
  });

  const term = search.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!history || !term) return history ?? [];
    return history.filter((list) => matchesHistory(list, term));
  }, [history, term]);

  const handleRestore = async (historyList: HistoryList) => {
    setRestoreFailedId(null);

    try {
      // Let the server use the snapshot's original name. Only legacy unnamed snapshots
      // need a localized fallback; never replace a saved name with the completion date.
      const { listId } = await restoreMutation.mutateAsync({
        historyId: historyList.id,
        ...(historyList.listName?.trim()
          ? {}
          : { name: t('list.restoredName', { date: formatDate(historyList.completedAt) }) }),
      });
      router.push(`/lists/${listId}`);
    } catch {
      setRestoreFailedId(historyList.id);
    }
  };

  // History is fetched on the client, so dates keep the visitor's own time zone rather than the
  // UTC zone the provider uses for server-rendered text.
  const formatDate = (date: string) => {
    return format.dateTime(new Date(date), {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  };

  const isWaiting = status !== 'authenticated' || !session?.user || isLoading;

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6">
      <div className="max-w-4xl mx-auto">
        {/* Back Button */}
        <div className="mb-6">
          <Link
            href="/"
            className="inline-flex items-center gap-2 text-blue-600 hover:text-blue-800 font-medium"
          >
            <span>←</span>
            <span>{t('page.backHome')}</span>
          </Link>
        </div>

        {/* Header */}
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold mb-2 text-gray-900">📜 {t('page.title')}</h1>
          <p className="text-gray-700">{t('page.subtitle')}</p>
        </div>

        {isWaiting ? (
          <div className="text-center text-gray-500">{tCommon('loading')}</div>
        ) : (
          <>
            {isError && (
              <div className="mb-4 rounded-2xl bg-white p-5 text-center shadow-sm">
                <p role="alert" className="text-red-700">
                  {t('page.loadFailed')}
                </p>
                <button
                  type="button"
                  className="mt-3 rounded-xl bg-blue-600 px-5 py-3 font-medium text-white"
                  onClick={() => void refetch()}
                >
                  {t('page.retry')}
                </button>
              </div>
            )}
            {history?.length === 0 && !isError && (
              <div className="bg-white rounded-2xl p-8 shadow-lg text-center">
                <div className="text-6xl mb-4">🛒</div>
                <p className="text-gray-700 text-lg mb-4">{t('empty.title')}</p>
                <p className="text-gray-600 mb-6">{t('empty.hint')}</p>
                <Link
                  href="/lists"
                  className="inline-block bg-blue-600 text-white px-6 py-3 rounded-xl hover:bg-blue-700 transition-colors"
                >
                  {t('empty.toLists')}
                </Link>
              </div>
            )}
            {!!history?.length && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 rounded-2xl border border-blue-100 bg-white px-3 shadow-sm focus-within:ring-2 focus-within:ring-blue-500">
                  <Search className="size-5 shrink-0 text-gray-500" aria-hidden="true" />
                  <input
                    type="search"
                    aria-label={t('page.search')}
                    placeholder={t('page.searchHint')}
                    className="min-w-0 flex-1 py-3 text-base text-gray-900 outline-none placeholder:text-gray-500 [&::-webkit-search-cancel-button]:hidden"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label={t('page.clearSearch')}
                      className="-mr-2 rounded-full p-3 text-gray-600 hover:bg-gray-100"
                      onClick={() => setSearch('')}
                    >
                      <X className="size-5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {!visible.length && (
                  <p role="status" className="p-5 text-center text-gray-700">
                    {t('page.noMatches')}
                  </p>
                )}
                {visible.map((list) => {
                  const isExpanded = expandedId === list.id;
                  const completedDate = formatDate(list.completedAt);
                  const hasName = !!list.listName?.trim();
                  return (
                    <div key={list.id} className="bg-white rounded-2xl shadow-lg overflow-hidden">
                      {/* List Header - Clickable */}
                      <button
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedId(isExpanded ? null : list.id)}
                        className="w-full p-6 flex items-center justify-between gap-2 hover:bg-gray-50 transition-colors"
                      >
                        <div className="flex items-center gap-4 min-w-0">
                          <span className="text-2xl shrink-0">{isExpanded ? '📂' : '📁'}</span>
                          <div className="text-left min-w-0">
                            <h3 className="text-lg font-semibold text-gray-900 wrap-anywhere">
                              {hasName ? list.listName : completedDate}
                            </h3>
                            {hasName && (
                              <time
                                dateTime={list.completedAt}
                                className="block text-sm text-gray-600"
                              >
                                {completedDate}
                              </time>
                            )}
                            <p className="text-sm text-gray-600">
                              {t('list.itemCount', { count: list.items.length })}
                            </p>
                          </div>
                        </div>
                        <div className="text-gray-400 text-2xl shrink-0">
                          {isExpanded ? '▼' : '▶'}
                        </div>
                      </button>

                      {/* Expanded Content */}
                      {isExpanded && (
                        <div className="px-6 pb-6 border-t border-gray-100">
                          {/* Action Buttons */}
                          <div className="flex gap-2 mb-4 pt-4">
                            <button
                              onClick={() => handleRestore(list)}
                              disabled={restoring}
                              className="flex-1 bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 transition-colors font-semibold disabled:opacity-50"
                            >
                              {restoring ? t('list.restoring') : t('list.restore')}
                            </button>
                            <button
                              disabled={restoring}
                              onClick={openModalFromTrigger(() =>
                                setDeleting({
                                  id: list.id,
                                  title: list.listName?.trim() || completedDate,
                                })
                              )}
                              className="bg-red-600 text-white px-4 py-2 rounded-lg hover:bg-red-700 transition-colors font-semibold"
                            >
                              {tCommon('delete')}
                            </button>
                          </div>

                          {restoreFailedId === list.id && (
                            <p role="alert" className="mb-3 text-red-700">
                              {t('list.restoreFailed')}
                            </p>
                          )}
                          {/* Items List */}
                          <div className="space-y-2">
                            {list.items.map((item) => {
                              const productName = localizedName(
                                { name: item.productName, nameEn: item.productNameEn },
                                locale
                              );
                              const productNames = namesOf({
                                name: item.productName,
                                nameEn: item.productNameEn,
                              });
                              const imageUrl =
                                (item.variantPicture &&
                                  productImageUrl(item.variantPicture, locale)) ??
                                productImageUrl(
                                  {
                                    imageUrl: item.productImageUrl,
                                    imageTextLocale: item.imageTextLocale,
                                    localizedImages: item.localizedImages,
                                  },
                                  locale
                                );
                              return (
                                <div
                                  key={item.id}
                                  className="flex items-center gap-3 p-3 rounded-lg bg-gray-50"
                                >
                                  {imageUrl ? (
                                    <Image
                                      src={imageUrl}
                                      alt={productName}
                                      width={32}
                                      height={32}
                                      className="w-8 h-8 object-contain"
                                    />
                                  ) : (
                                    <ProductPlaceholder className="w-8 h-8" />
                                  )}
                                  <div className="flex-1">
                                    <LocalizedName
                                      names={productNames}
                                      locale={locale}
                                      primaryClassName="font-medium text-gray-900"
                                    />
                                    {item.variantName && (
                                      <LocalizedName
                                        names={namesOf({
                                          name: item.variantName,
                                          nameEn: item.variantNameEn,
                                        })}
                                        locale={locale}
                                        className="text-sm text-gray-600"
                                      />
                                    )}
                                    <LocalizedName
                                      names={namesOf({
                                        name: item.categoryName,
                                        nameEn: item.categoryNameEn,
                                      })}
                                      locale={locale}
                                      primaryOnly
                                      className="text-sm text-gray-600"
                                    />
                                    {item.note && (
                                      <p className="text-xs text-gray-500">{item.note}</p>
                                    )}
                                  </div>
                                  {item.isPurchased && (
                                    <span className="text-green-600 font-semibold">✓</span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {deleting && <DeleteHistoryDialog {...deleting} onClose={() => setDeleting(null)} />}
          </>
        )}
      </div>
    </div>
  );
}
