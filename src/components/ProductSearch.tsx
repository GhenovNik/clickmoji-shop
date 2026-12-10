'use client';

import { useState, useEffect, useRef } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useSessionVerificationPending } from '@/providers/QueryProvider';
import { useLocale, useTranslations } from 'next-intl';
import { listsQueryKey, useActiveList } from '@/hooks/useListsQuery';
import { queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { LocalizedName } from '@/components/ui/LocalizedName';
import { productImageUrl } from '@/lib/product-image';
import { cn } from '@/lib/utils';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { PendingEmojiActions } from '@/components/products/PendingEmojiActions';
import { settleCatalogAddAttempt, type CatalogAddAttempt } from '@/lib/catalog-add-attempt';

type SearchProduct = {
  id: string;
  name: string;
  nameEn: string;
  emoji: string;
  isCustom: boolean;
  imageUrl: string | null;
  imageTextLocale?: string | null;
  localizedImages?: unknown;
  variants?: { id: string; name: string; nameEn: string; emoji: string }[];
  category: {
    id: string;
    name: string;
    nameEn?: string | null;
    emoji: string;
    isCustom: boolean;
    imageUrl: string | null;
  };
};

const searchProductsAPI = async (query: string, locale: string): Promise<SearchProduct[]> => {
  if (!query.trim()) return [];
  // The language is sent explicitly, so a response always matches the key it is cached under.
  const res = await fetch(
    `/api/search?q=${encodeURIComponent(query)}&locale=${encodeURIComponent(locale)}`
  );
  if (!res.ok) throw new Error('Search failed');
  return res.json();
};

const addProductToListAPI = async (
  listId: string,
  productId: string,
  variantId?: string | null
) => {
  const res = await fetch(`/api/lists/${listId}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [{ productId, variantId: variantId || null }],
    }),
  });
  if (!res.ok) throw new Error('Failed to add product');
  return res.json();
};

// A message the server wrote for the request language. Any other failure (a page that is not JSON,
// a network error) has no text the user can read, so it gets the localized fallback instead.
class ServerMessageError extends Error {}

const createSmartProductAPI = async (productName: string) => {
  const res = await fetch('/api/products/smart-create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productName }),
  });
  if (!res.ok) {
    const error: { error?: unknown } | null = await res.json().catch(() => null);
    if (typeof error?.error === 'string' && error.error.trim()) {
      throw new ServerMessageError(error.error);
    }
    throw new Error('Failed to create product');
  }
  return res.json();
};

export default function ProductSearch({ compact = false }: { compact?: boolean }) {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [feedback, setFeedback] = useState<{
    listId: string | null;
    query: string;
    text: string;
  } | null>(null);
  const [createdProduct, setCreatedProduct] = useState<CatalogAddAttempt | null>(null);
  const [emojiTarget, setEmojiTarget] = useState<{
    offer: PendingEmojiOffer;
    id: string;
    name: string;
    listId: string;
    added: boolean;
  } | null>(null);
  const nextAttemptId = useRef(0);
  const operationPending = useRef(false);
  const targetVersion = useRef(0);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string | null>>({});
  const searchRef = useRef<HTMLDivElement>(null);
  const { activeListId } = useActiveList();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const sessionPending = useSessionVerificationPending();
  const t = useTranslations('catalog');
  const locale = useLocale();
  const addError =
    feedback?.listId === activeListId && feedback.query === query ? feedback.text : '';
  const retryProduct =
    createdProduct?.status === 'failed' &&
    createdProduct.listId === activeListId &&
    createdProduct.query === query
      ? createdProduct
      : null;
  const setAddError = (text: string) => setFeedback({ listId: activeListId, query, text });

  // Ignore stale continuations, including switching away and back while a request is pending.
  useEffect(() => {
    targetVersion.current += 1;
  }, [activeListId, query]);

  // Debounce query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, 300);

    return () => clearTimeout(timer);
  }, [query]);

  // Search query
  const { data: results = [], isLoading } = useQuery({
    queryKey: queryKeys.searchQuery(debouncedQuery, locale),
    queryFn: () => searchProductsAPI(debouncedQuery, locale),
    enabled: debouncedQuery.trim().length > 0 && !sessionPending,
  });

  // Show dropdown when there are results or loading
  useEffect(() => {
    if (debouncedQuery.trim().length > 0) {
      setIsOpen(true);
    } else {
      setIsOpen(false);
    }
  }, [debouncedQuery, results]);

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (searchRef.current && !searchRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const addProductMutation = useMutation({
    mutationFn: ({
      listId,
      productId,
      variantId,
    }: {
      listId: string;
      productId: string;
      variantId?: string | null;
    }) => addProductToListAPI(listId, productId, variantId),
    onSuccess: (_, variables) => {
      refreshQueryCache(queryClient, [listsQueryKey, queryKeys.list(variables.listId)]);
    },
  });

  const handleAddProduct = async (product: SearchProduct) => {
    if (operationPending.current) return;
    setAddError('');
    if (!session?.user) {
      router.push('/login');
      return;
    }

    if (!activeListId) {
      setAddError(t('shared.selectListFirst'));
      return;
    }

    const version = targetVersion.current;
    operationPending.current = true;
    try {
      const variantId = selectedVariants[product.id] || product.variants?.[0]?.id || null;

      await addProductMutation.mutateAsync({
        listId: activeListId,
        productId: product.id,
        variantId,
      });
    } catch (error) {
      console.error('Error adding product:', error);
      if (version === targetVersion.current) setAddError(t('shared.addProductFailed'));
      return;
    } finally {
      operationPending.current = false;
    }

    if (version !== targetVersion.current) return;
    setQuery('');
    setDebouncedQuery('');
    setIsOpen(false);
    setSelectedVariants({});
    setCreatedProduct(null);
    router.push(`/lists/${activeListId}`);
  };

  const handleCreateWithAI = async () => {
    if (operationPending.current) return;
    setAddError('');
    if (!session?.user) {
      router.push('/login');
      return;
    }

    if (!activeListId) {
      setAddError(t('shared.selectListFirst'));
      return;
    }

    if (!query.trim()) {
      return;
    }

    const version = targetVersion.current;
    operationPending.current = true;
    setIsCreating(true);
    const attemptId = ++nextAttemptId.current;
    let offer = retryProduct && emojiTarget?.id === retryProduct.productId ? emojiTarget : null;
    let catalogProduct: CatalogAddAttempt | null = retryProduct
      ? { ...retryProduct, attemptId, status: 'pending' }
      : null;

    try {
      if (!catalogProduct) {
        const createResult = await createSmartProductAPI(query.trim());
        // The catalog write completed, but do not add an obsolete query to any list.
        if (version !== targetVersion.current) return;
        offer = createResult.emojiOffer
          ? {
              offer: createResult.emojiOffer,
              id: createResult.product.id,
              name: localizedName(createResult.product, locale),
              listId: activeListId,
              added: false,
            }
          : null;
        setEmojiTarget(offer);
        catalogProduct = {
          attemptId,
          listId: activeListId,
          query,
          productId: createResult.product.id,
          exists: Boolean(createResult.exists),
          status: 'pending',
        };
      }

      // Add product to list
      setCreatedProduct(catalogProduct);
      await addProductMutation.mutateAsync({
        listId: activeListId,
        productId: catalogProduct.productId,
      });
      // Record the committed write even when its navigation/query effects are stale.
      setCreatedProduct((current) => settleCatalogAddAttempt(current, attemptId, 'succeeded'));
    } catch (error) {
      console.error('Error creating product with AI:', error);
      setCreatedProduct((current) => settleCatalogAddAttempt(current, attemptId, 'failed'));
      if (version === targetVersion.current)
        setAddError(
          catalogProduct
            ? t(
                catalogProduct.exists ? 'search.existingButAddFailed' : 'search.createdButAddFailed'
              )
            : error instanceof ServerMessageError
              ? error.message
              : t('search.createFailed')
        );
      return;
    } finally {
      operationPending.current = false;
      setIsCreating(false);
    }

    if (version !== targetVersion.current) return;
    setQuery('');
    setDebouncedQuery('');
    setIsOpen(false);
    setSelectedVariants({});
    if (offer) setEmojiTarget({ ...offer, added: true });
    else router.push(`/lists/${activeListId}`);
  };

  return (
    <div ref={searchRef} className="relative w-full max-w-md mx-auto">
      {emojiTarget && emojiTarget.listId === activeListId && (
        <div className="mb-3 space-y-2">
          <p>{emojiTarget.name}</p>
          <PendingEmojiActions
            key={emojiTarget.id}
            offer={emojiTarget.offer}
            productId={emojiTarget.id}
            name={emojiTarget.name}
            onSaved={() => router.refresh()}
          />
          {emojiTarget.added && (
            <Link href={`/lists/${activeListId}`} className="text-blue-600 underline">
              {t('search.openList')}
            </Link>
          )}
        </div>
      )}
      {/* Search Input */}
      <div className="relative">
        <input
          type="text"
          value={query}
          onChange={(e) => {
            targetVersion.current += 1;
            setQuery(e.target.value);
            setCreatedProduct(null);
            setEmojiTarget(null);
            setFeedback(null);
          }}
          placeholder={t('search.placeholder')}
          className={cn(
            'w-full px-4 pr-10 rounded-xl border-2 border-gray-300 focus:border-blue-500 focus:outline-none text-gray-900',
            compact ? 'min-h-11 py-2 text-sm' : 'py-3'
          )}
        />
        <div className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400">🔍</div>
      </div>

      {addError && (
        <p role="alert" className="text-red-500 text-sm mt-2">
          {addError}
        </p>
      )}

      {retryProduct && (
        <button
          onClick={handleCreateWithAI}
          disabled={isCreating || addProductMutation.isPending}
          className="text-blue-600 underline text-sm mt-2 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {t('search.retryListAdd')}
        </button>
      )}

      {/* Results Dropdown */}
      {isOpen && (
        <div className="absolute z-10 w-full mt-2 bg-white rounded-xl shadow-lg max-h-96 overflow-y-auto">
          {isLoading ? (
            <div className="p-4 text-center text-gray-500">{t('search.searching')}</div>
          ) : results.length === 0 ? (
            <div className="p-4">
              <p className="text-center text-gray-500 mb-3">{t('search.noResults')}</p>
              {!retryProduct && (
                <button
                  onClick={handleCreateWithAI}
                  disabled={isCreating || !query.trim()}
                  className="w-full bg-gradient-to-r from-purple-500 to-indigo-600 hover:from-purple-600 hover:to-indigo-700 text-white px-4 py-3 rounded-lg font-semibold transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  {isCreating ? (
                    <>
                      <span className="animate-spin">⏳</span>
                      <span>{t('search.creating')}</span>
                    </>
                  ) : (
                    <>
                      <span>✨</span>
                      <span>{t('search.createWithAi')}</span>
                    </>
                  )}
                </button>
              )}
              <p className="text-xs text-gray-400 mt-2 text-center">
                {t('search.aiHintCategory')}
                <br />
                {t('search.aiHintImage')}
              </p>
            </div>
          ) : (
            <div className="py-2">
              {results.map((product) => {
                const name = localizedName(product, locale);
                const imageUrl = productImageUrl(product, locale);
                return (
                  <button
                    key={product.id}
                    onClick={() => handleAddProduct(product)}
                    disabled={addProductMutation.isPending}
                    className="w-full px-4 py-3 hover:bg-gray-100 flex items-center gap-3 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {product.isCustom && imageUrl ? (
                      <Image
                        src={imageUrl}
                        alt={name}
                        width={48}
                        height={48}
                        className="w-12 h-12 object-contain"
                      />
                    ) : (
                      <span className="text-3xl">{product.emoji}</span>
                    )}
                    <div className="flex-1 text-left">
                      <LocalizedName
                        names={namesOf(product)}
                        locale={locale}
                        primaryClassName="font-medium text-gray-900"
                      />
                      <p className="text-sm text-gray-500 flex items-center gap-1">
                        {product.category.isCustom && product.category.imageUrl ? (
                          <Image
                            src={product.category.imageUrl}
                            alt=""
                            width={20}
                            height={20}
                            className="w-5 h-5 object-contain inline-block"
                          />
                        ) : (
                          <span>{product.category.emoji}</span>
                        )}
                        <LocalizedName
                          names={namesOf(product.category)}
                          locale={locale}
                          primaryOnly
                        />
                      </p>
                      {product.variants && product.variants.length > 0 && (
                        <div className="mt-2">
                          <select
                            value={selectedVariants[product.id] || ''}
                            onChange={(event) => {
                              event.stopPropagation();
                              setSelectedVariants((current) => ({
                                ...current,
                                [product.id]: event.target.value || null,
                              }));
                            }}
                            onClick={(event) => event.stopPropagation()}
                            className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-900"
                          >
                            <option value="">{t('shared.noVariant')}</option>
                            {product.variants.map((variant) => (
                              <option key={variant.id} value={variant.id}>
                                {variant.emoji ? `${variant.emoji} ` : ''}
                                {localizedName(variant, locale)}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                    <span className="text-green-600 font-semibold">
                      {addProductMutation.isPending ? '⏳' : '+'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
