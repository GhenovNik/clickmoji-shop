'use client';

import { Search, Loader2, Sparkles } from 'lucide-react';
import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useSessionVerificationPending } from '@/providers/QueryProvider';
import { useLocale, useTranslations } from 'next-intl';
import { listsQueryKey, useActiveList } from '@/hooks/useListsQuery';
import { useQueryView } from '@/hooks/useQueryView';
import { queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';
import { draftName, localizedName, namesOf } from '@/lib/catalog-name';
import { LocalizedName, VariantSuffix } from '@/components/ui/LocalizedName';
import { cardId, cardImageUrl, cardName, type ProductCard } from '@/lib/product-card';
import type { ProductDraft } from '@/lib/product-choice';
import {
  draftFormKey,
  ServerMessageError,
  smartCreate,
  type CreateChoice,
} from '@/lib/smart-create';
import { ProductCardList } from '@/components/products/ProductCardList';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import { ProductCreateDraftForm } from '@/components/products/ProductCreateDraftForm';
import { ProductImage } from '@/components/ui/ProductImage';
import { useCatalogCategories } from '@/hooks/useCatalogCategories';
import { cn } from '@/lib/utils';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { PendingEmojiActions } from '@/components/products/PendingEmojiActions';
import { settleCatalogAddAttempt, type CatalogAddAttempt } from '@/lib/catalog-add-attempt';

const NO_RESULTS: ProductCard[] = [];

const searchProductsAPI = async (query: string, locale: string): Promise<ProductCard[]> => {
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

export default function ProductSearch({ compact = false }: { compact?: boolean }) {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  // What is running: the proposal of a draft, or the creation the person confirmed.
  const [creating, setCreating] = useState<'draft' | 'product' | null>(null);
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
  // The server's answer to "create"; it belongs to the query it was given for.
  const [answer, setAnswer] = useState<(CreateChoice & { query: string }) | null>(null);
  const isCreating = creating !== null;
  const nextAttemptId = useRef(0);
  const operationPending = useRef(false);
  const targetVersion = useRef(0);
  const draftRequestId = useRef(0);
  const activeListRef = useRef<string | null>(null);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string | null>>({});
  const searchRef = useRef<HTMLDivElement>(null);
  const { activeListId } = useActiveList();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const sessionPending = useSessionVerificationPending();
  const t = useTranslations('catalog');
  const locale = useLocale();
  const choice = answer?.query === query ? answer : null;
  const hasDraftForm = Boolean(choice?.draft && (choice.canReject || choice.cards.length === 0));
  const categoriesQuery = useCatalogCategories({ enabled: hasDraftForm });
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
    activeListRef.current = activeListId;
  }, [activeListId, query]);

  useEffect(() => {
    draftRequestId.current += 1;
  }, [activeListId]);

  // Debounce query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, 300);

    return () => clearTimeout(timer);
  }, [query]);

  // Search query
  const searchKey = queryKeys.searchQuery(debouncedQuery, locale);
  const searchQuery = useQuery({
    queryKey: searchKey,
    queryFn: () => searchProductsAPI(debouncedQuery, locale),
    enabled: debouncedQuery.trim().length > 0 && !sessionPending,
  });
  const results = searchQuery.data ?? NO_RESULTS;
  const searchView = useQueryView(searchQuery, searchKey, { empty: results.length === 0 });

  // "Nothing found" is only true for the query as it is typed now.
  const isSearching =
    sessionPending ||
    searchView === 'loading' ||
    (results.length === 0 && query !== debouncedQuery);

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

  const handleAddProduct = async (product: ProductCard) => {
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
      const variantId = product.matchedVariant?.id ?? selectedVariants[product.id] ?? null;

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

  const runCreateAndAdd = async ({
    name,
    shown,
    draft,
  }: {
    name: string;
    shown: ProductCard[];
    draft?: ProductDraft;
  }) => {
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

    if (!name) {
      return;
    }

    const version = targetVersion.current;
    operationPending.current = true;
    setCreating(draft || retryProduct ? 'product' : 'draft');
    const attemptId = ++nextAttemptId.current;
    let offer = retryProduct && emojiTarget?.id === retryProduct.productId ? emojiTarget : null;
    let catalogProduct: CatalogAddAttempt | null = retryProduct
      ? { ...retryProduct, attemptId, status: 'pending' }
      : null;

    try {
      if (!catalogProduct) {
        const result = await smartCreate({ name, shown, draft });
        // The catalog write completed, but do not add an obsolete query to any list.
        if (version !== targetVersion.current) return;
        if (result.kind === 'choice') {
          setAnswer({ ...result.choice, query });
          return;
        }
        // FR-6: show an existing card instead of auto-adding it to the list.
        if (result.kind === 'exists') {
          setAnswer({ name, message: '', cards: [result.card], canReject: false, query });
          return;
        }
        setCreating('product');
        offer = result.emojiOffer
          ? {
              offer: result.emojiOffer,
              id: result.product.id,
              name: localizedName(result.product, locale),
              listId: activeListId,
              added: false,
            }
          : null;
        setEmojiTarget(offer);
        catalogProduct = {
          attemptId,
          listId: activeListId,
          query,
          productId: result.product.id,
          variantId: null,
          exists: false,
          status: 'pending',
        };
      }

      // Add product to list
      setCreatedProduct(catalogProduct);
      await addProductMutation.mutateAsync({
        listId: activeListId,
        productId: catalogProduct.productId,
        variantId: catalogProduct.variantId,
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
      setCreating(null);
    }

    if (version !== targetVersion.current) return;
    setQuery('');
    setDebouncedQuery('');
    setIsOpen(false);
    setAnswer(null);
    setSelectedVariants({});
    if (offer) setEmojiTarget({ ...offer, added: true });
    else router.push(`/lists/${activeListId}`);
  };

  const handleCreateWithAI = async () => {
    if (hasDraftForm && !retryProduct) return;
    await runCreateAndAdd({ name: query.trim(), shown: choice?.cards ?? [] });
  };

  const handleConfirmDraft = async (confirmedDraft: ProductDraft) => {
    if (!choice) return;
    await runCreateAndAdd({ name: choice.name, shown: choice.cards, draft: confirmedDraft });
  };

  const handleRequestDraft = async (newName: string) => {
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
    const trimmed = newName.trim();
    if (!trimmed) return;

    const requestId = ++draftRequestId.current;
    const startedListId = activeListId;
    operationPending.current = true;
    setCreating('draft');
    try {
      const result = await smartCreate({ name: trimmed, shown: [] });
      if (requestId !== draftRequestId.current || activeListRef.current !== startedListId) return;
      if (result.kind === 'choice') {
        setQuery(trimmed);
        setDebouncedQuery(trimmed);
        setAnswer({ ...result.choice, query: trimmed });
        return;
      }
      if (result.kind === 'exists') {
        setQuery(trimmed);
        setDebouncedQuery(trimmed);
        setAnswer({
          name: trimmed,
          message: '',
          cards: [result.card],
          canReject: false,
          query: trimmed,
        });
      }
    } catch (error) {
      console.error('Error requesting product draft:', error);
      if (requestId === draftRequestId.current && activeListRef.current === startedListId) {
        setAddError(error instanceof ServerMessageError ? error.message : t('search.createFailed'));
      }
    } finally {
      operationPending.current = false;
      setCreating(null);
    }
  };

  const handleCancelDraft = () => {
    if (operationPending.current) return;
    draftRequestId.current += 1;
    setAnswer(null);
    setFeedback(null);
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
            draftRequestId.current += 1;
            setQuery(e.target.value);
            setCreatedProduct(null);
            setEmojiTarget(null);
            setFeedback(null);
            setAnswer(null);
          }}
          placeholder={t('search.placeholder')}
          className={cn(
            'w-full px-4 pr-10 rounded-xl border-2 border-gray-300 focus:border-blue-500 focus:outline-none text-gray-900',
            compact ? 'min-h-11 py-2 text-sm' : 'py-3'
          )}
        />
        <Search
          className="absolute right-3 top-1/2 size-5 -translate-y-1/2 text-gray-400"
          aria-hidden="true"
        />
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
          {isSearching && !choice ? (
            <div className="p-4 text-center text-gray-500">{t('search.searching')}</div>
          ) : !choice && searchView === 'failed' ? (
            <div className="p-4 text-center">
              <p role="alert" className="mb-3 text-red-600">
                {t('shared.searchFailed')}
              </p>
              <button
                type="button"
                onClick={() => void searchQuery.refetch()}
                className="min-h-11 text-blue-600 underline"
              >
                {t('shared.searchRetry')}
              </button>
            </div>
          ) : choice || results.length === 0 ? (
            <div className="p-4">
              {choice ? (
                <div className="mb-3 space-y-3 text-sm text-gray-700">
                  <p role="status">
                    {choice.canReject || choice.cards.length === 0
                      ? choice.message
                      : t('shared.exactExists')}
                  </p>
                  <ProductCardList
                    cards={choice.cards}
                    label={t('shared.existingCards')}
                    disabled={isCreating || addProductMutation.isPending}
                    onPick={(card) => void handleAddProduct(card)}
                  />
                  {choice.draft && hasDraftForm ? (
                    <ProductCreateDraftForm
                      key={draftFormKey(choice.name, choice.draft)}
                      initialName={choice.name}
                      draft={choice.draft}
                      categories={categoriesQuery.data ?? []}
                      categoriesLoading={categoriesQuery.isLoading}
                      confirmLabel={
                        choice.cards.length > 0 ? t('shared.notThisProduct') : undefined
                      }
                      busy={isCreating || addProductMutation.isPending}
                      onConfirm={(confirmedDraft) => void handleConfirmDraft(confirmedDraft)}
                      onRequestDraft={(newName) => void handleRequestDraft(newName)}
                      onCancel={handleCancelDraft}
                    />
                  ) : (
                    choice.draft &&
                    choice.canReject && (
                      <p>{t('shared.newProduct', { name: draftName(choice.draft, locale) })}</p>
                    )
                  )}
                </div>
              ) : (
                <p className="text-center text-gray-500 mb-3">{t('search.noResults')}</p>
              )}
              {!retryProduct &&
                !hasDraftForm &&
                (!choice || choice.canReject || choice.cards.length === 0) && (
                  <button
                    onClick={handleCreateWithAI}
                    disabled={isCreating || !query.trim()}
                    className="w-full bg-gradient-to-r from-purple-500 to-indigo-600 hover:from-purple-600 hover:to-indigo-700 text-white px-4 py-3 rounded-lg font-semibold transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                  >
                    {isCreating ? (
                      <>
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                        <span>
                          {t(
                            creating === 'product' ? 'shared.creatingConfirmed' : 'search.creating'
                          )}
                        </span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="size-4" aria-hidden="true" />
                        <span>
                          {t(choice?.canReject ? 'shared.notThisProduct' : 'search.createWithAi')}
                        </span>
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
                const name = cardName(product, locale);
                const imageUrl = cardImageUrl(product, locale);
                return (
                  <button
                    key={cardId(product)}
                    onClick={() => handleAddProduct(product)}
                    disabled={addProductMutation.isPending}
                    className="w-full px-4 py-3 hover:bg-gray-100 flex items-center gap-3 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <ProductImage src={imageUrl} alt={name} size={48} className="h-12 w-12" />
                    <div className="flex-1 text-left">
                      <LocalizedName
                        names={namesOf(product)}
                        locale={locale}
                        primaryClassName="font-medium text-gray-900"
                        suffix={
                          product.matchedVariant && (
                            <VariantSuffix
                              names={namesOf(product.matchedVariant)}
                              locale={locale}
                            />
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
                        <LocalizedName
                          names={namesOf(product.category)}
                          locale={locale}
                          primaryOnly
                        />
                      </p>
                      {!product.matchedVariant && product.variants.length > 0 && (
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
                                {localizedName(variant, locale)}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                    <span className="text-green-600 font-semibold">
                      {addProductMutation.isPending ? (
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        '+'
                      )}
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
