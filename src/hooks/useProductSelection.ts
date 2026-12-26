'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { useSessionVerificationPending } from '@/providers/QueryProvider';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { listsQueryKey, useActiveList } from './useListsQuery';
import { useQueryView } from './useQueryView';
import { useShopperState } from './useShopperState';
import { queryKeys } from '@/lib/query-keys';
import { useFamilyErrorText } from './family/useFamily';
import { useAddFamilyItems } from './family/useFamilyList';
import type { FamilyTarget } from './family/useFamilyTarget';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import { refreshQueryCache } from '@/lib/refresh-query-cache';

export type Product = {
  id: string;
  /** False for a private product of this person. */
  isGlobal?: boolean;
  name: string;
  nameEn: string;
  nameEs?: string | null;
  isCustom: boolean;
  imageUrl: string | null;
  imageTextLocale?: string | null;
  localizedImages?: unknown;
  variants?: {
    id: string;
    name: string;
    nameEn: string;
    nameEs?: string | null;
    imageUrl?: string | null;
    imageTextLocale?: string | null;
    localizedImages?: unknown;
    /** True for a variant that this person made. */
    isOwn?: boolean;
  }[];
  category: {
    id: string;
    name: string;
    nameEn?: string | null;
    nameEs?: string | null;
    emoji: string;
    isCustom: boolean;
    imageUrl: string | null;
  };
};

// API functions
const fetchProductsByCategoryAPI = async (categoryId: string): Promise<Product[]> => {
  const res = await fetch(`/api/products?categoryId=${categoryId}`);
  if (!res.ok) throw new Error('Failed to fetch products');
  return res.json();
};

const fetchFavoritesAPI = async () => {
  const res = await fetch('/api/favorites');
  if (!res.ok) throw new Error('Failed to fetch favorites');
  return res.json();
};

type FavoriteTarget = { productId: string } | { variantId: string };

const addFavoriteAPI = async (target: FavoriteTarget) => {
  const res = await fetch('/api/favorites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(target),
  });
  if (!res.ok) throw new Error('Failed to add favorite');
  return res.json();
};

const removeFavoriteAPI = async (target: FavoriteTarget) => {
  const params = new URLSearchParams(target as Record<string, string>);
  const res = await fetch(`/api/favorites?${params}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error('Failed to remove favorite');
  return res.json();
};

// A guest marks products, signs in, and lands back here; the marks live under this key in
// sessionStorage just long enough for the round trip.
const selectionStorageKey = (categoryId: string) => `product-selection:${categoryId}`;

type SavedSelection = { products: string[]; variants: Record<string, string> };

function readSavedSelection(raw: string | null): SavedSelection | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { products, variants } = parsed as { products?: unknown; variants?: unknown };
  if (!Array.isArray(products) || products.some((id) => typeof id !== 'string')) return null;
  const cleanVariants: Record<string, string> = {};
  if (variants !== undefined) {
    if (typeof variants !== 'object' || variants === null || Array.isArray(variants)) return null;
    for (const [productId, variantId] of Object.entries(variants)) {
      if (typeof variantId !== 'string') return null;
      cleanVariants[productId] = variantId;
    }
  }
  return { products, variants: cleanVariants };
}

const addToListAPI = async (
  listId: string,
  items: { productId: string; variantId?: string | null }[]
) => {
  const res = await fetch(`/api/lists/${listId}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  if (!res.ok) throw new Error('Failed to add items to list');
  return res.json();
};

const NO_PRODUCTS: Product[] = [];

export function useProductSelection(categoryId: string, familyTarget?: FamilyTarget | null) {
  const router = useRouter();
  const { data: session } = useSession();
  const sessionPending = useSessionVerificationPending();
  const shopper = useShopperState();
  const { activeListId } = useActiveList({ enabled: !familyTarget });
  const queryClient = useQueryClient();
  const t = useTranslations('catalog.shared');
  const locale = useLocale();

  const [selectedProducts, setSelectedProducts] = useState<Set<string>>(new Set());
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string | null>>({});
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState('');
  const addPending = useRef(false);
  const restoredRef = useRef(false);

  // Query for products by category
  const productsKey = queryKeys.categoryProductsIn(categoryId, locale);
  const productsQuery = useQuery({
    queryKey: productsKey,
    queryFn: () => fetchProductsByCategoryAPI(categoryId),
    // After a language switch the same products stay on the page, in the old order, until the order
    // of the new language arrives, and also if it never does. Time 0 marks them as stale, so they
    // are always fetched again.
    initialData: () =>
      queryClient
        .getQueriesData<Product[]>({ queryKey: queryKeys.categoryProducts(categoryId) })
        .find(([, data]) => data)?.[1],
    initialDataUpdatedAt: 0,
    enabled: !!categoryId && !sessionPending,
  });
  const { isLoading: productsLoading, isError: productsError } = productsQuery;
  const visibleProducts = productsQuery.data ?? NO_PRODUCTS;
  // A family list takes the shared catalogue only; the server refuses a private product or variant.
  const products = useMemo(
    () =>
      familyTarget
        ? visibleProducts
            .filter((one) => one.isGlobal)
            .map((one) => ({ ...one, variants: one.variants?.filter(({ isOwn }) => !isOwn) }))
        : visibleProducts,
    [familyTarget, visibleProducts]
  );
  const addFamilyItems = useAddFamilyItems(
    familyTarget?.membership ?? null,
    familyTarget?.listId ?? ''
  );
  const familyErrorText = useFamilyErrorText();
  const loading = productsLoading || sessionPending;
  const queryView = useQueryView(productsQuery, productsKey, { empty: products.length === 0 });

  // Restore the guest's marks once, after the catalogue arrives; anything the catalogue no
  // longer has is dropped, and the stored copy is deleted either way.
  // A failed catalogue load must not consume the stored marks: they stay in storage for the
  // next mount instead of being dropped by a restore against an empty catalogue.
  useEffect(() => {
    if (restoredRef.current || !categoryId || loading || productsError) return;
    restoredRef.current = true;
    const key = selectionStorageKey(categoryId);
    let saved: SavedSelection | null = null;
    try {
      saved = readSavedSelection(window.sessionStorage.getItem(key));
      window.sessionStorage.removeItem(key);
    } catch {
      return;
    }
    if (!saved) return;
    const catalogIds = new Set(products.map((product) => product.id));
    const picked = [...new Set(saved.products)].filter((id) => catalogIds.has(id));
    if (picked.length === 0) return;
    const pickedSet = new Set(picked);
    const variantIdsByProduct = new Map(
      products.map((product) => [
        product.id,
        new Set((product.variants ?? []).map((variant) => variant.id)),
      ])
    );
    const variants: Record<string, string> = {};
    for (const [productId, variantId] of Object.entries(saved.variants)) {
      // A variant that is gone or belongs to another product leaves the product picked bare.
      if (pickedSet.has(productId) && variantIdsByProduct.get(productId)?.has(variantId)) {
        variants[productId] = variantId;
      }
    }
    setSelectedProducts(new Set(picked));
    setSelectedVariants(variants);
  }, [categoryId, loading, productsError, products]);

  // Query for favorites
  const { data: favoritesData = [] } = useQuery({
    queryKey: queryKeys.favorites(),
    queryFn: fetchFavoritesAPI,
    enabled: shopper === 'account',
  });

  // A starred variant is its own favorite: it does not make the whole product a favorite.
  type FavoriteRow = { product: { id: string }; variant?: { id: string } | null };
  const favoriteProducts = new Set<string>(
    (favoritesData as FavoriteRow[]).filter((fav) => !fav.variant).map((fav) => fav.product.id)
  );
  const favoriteVariants = new Set<string>(
    (favoritesData as FavoriteRow[]).flatMap((fav) => (fav.variant ? [fav.variant.id] : []))
  );

  // Mutation for adding favorite
  const addFavoriteMutation = useMutation({
    mutationFn: addFavoriteAPI,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.favorites() });
    },
  });

  // Mutation for removing favorite
  const removeFavoriteMutation = useMutation({
    mutationFn: removeFavoriteAPI,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.favorites() });
    },
  });

  const saveSelectionForLogin = () => {
    if (!categoryId) return;
    const variants: Record<string, string> = {};
    for (const [productId, variantId] of Object.entries(selectedVariants)) {
      if (typeof variantId === 'string') variants[productId] = variantId;
    }
    try {
      window.sessionStorage.setItem(
        selectionStorageKey(categoryId),
        JSON.stringify({ products: [...selectedProducts], variants })
      );
    } catch {
      // Storage unavailable: the guest signs in without their marks rather than crashing.
    }
  };

  const toggleProduct = (product: Product) => {
    setSelectedProducts((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(product.id)) {
        newSet.delete(product.id);
        setSelectedVariants((current) => {
          const updated = { ...current };
          delete updated[product.id];
          return updated;
        });
      } else {
        // Tapping the card picks the product itself; a variant is picked from its menu.
        newSet.add(product.id);
      }
      return newSet;
    });
  };

  // Picking the variant that is already picked takes the product off the selection; another
  // variant replaces it, since one product is added to the list once.
  const selectVariant = (product: Product, variantId: string) => {
    const alreadyPicked =
      selectedProducts.has(product.id) && selectedVariants[product.id] === variantId;
    setSelectedProducts((prev) => {
      const newSet = new Set(prev);
      if (alreadyPicked) newSet.delete(product.id);
      else newSet.add(product.id);
      return newSet;
    });
    setSelectedVariants((current) => {
      const updated = { ...current };
      if (alreadyPicked) delete updated[product.id];
      else updated[product.id] = variantId;
      return updated;
    });
  };

  /** A variant that is gone leaves its product picked bare. */
  const forgetVariant = (variantId: string) =>
    setSelectedVariants((current) =>
      Object.fromEntries(Object.entries(current).filter(([, id]) => id !== variantId))
    );

  const toggleFavorite = async (productId: string) => {
    if (!session?.user) {
      alert(t('signInForFavorites'));
      return;
    }

    await toggleFavoriteTarget({ productId }, favoriteProducts.has(productId));
  };

  const toggleVariantFavorite = async (variantId: string) => {
    if (!session?.user) {
      alert(t('signInForFavorites'));
      return;
    }

    await toggleFavoriteTarget({ variantId }, favoriteVariants.has(variantId));
  };

  const toggleFavoriteTarget = async (target: FavoriteTarget, isFavorite: boolean) => {
    try {
      if (isFavorite) {
        await removeFavoriteMutation.mutateAsync(target);
      } else {
        await addFavoriteMutation.mutateAsync(target);
      }
    } catch (error) {
      console.error('Error toggling favorite:', error);
    }
  };

  const addToList = async () => {
    if (addPending.current) return;
    setAddError('');
    if (!session?.user) {
      router.push('/login');
      return;
    }

    if (familyTarget && !familyTarget.canAdd) return;
    if (!familyTarget && !activeListId) {
      setAddError(t('selectListFirst'));
      return;
    }

    addPending.current = true;
    setAdding(true);

    // An own variant may have been picked before the page was opened for a family list.
    const closedVariants = new Set(
      familyTarget
        ? visibleProducts.flatMap(({ variants = [] }) =>
            variants.filter(({ isOwn }) => isOwn).map(({ id }) => id)
          )
        : []
    );
    const selectedItems = products
      .filter((product) => selectedProducts.has(product.id))
      .map((product) => {
        const variantId = selectedVariants[product.id] || null;
        return {
          productId: product.id,
          variantId: variantId && closedVariants.has(variantId) ? null : variantId,
        };
      });

    try {
      // This endpoint commits the entire validated batch or none of it.
      if (familyTarget) await addFamilyItems(selectedItems);
      else if (activeListId) await addToListAPI(activeListId, selectedItems);
    } catch (error) {
      console.error('Error adding items to list:', error);
      setAddError(familyTarget ? familyErrorText(error) : t('addProductsFailed'));
      return;
    } finally {
      addPending.current = false;
      setAdding(false);
    }

    setSelectedProducts(new Set());
    setSelectedVariants({});
    if (familyTarget || !activeListId) {
      router.push(`${FAMILY_LISTS_PATH}/${familyTarget?.listId ?? ''}`);
      return;
    }
    refreshQueryCache(queryClient, [listsQueryKey, queryKeys.list(activeListId)]);
    router.push(`/lists/${activeListId}`);
  };

  return {
    products,
    selectedProducts,
    selectedVariants,
    favoriteProducts,
    favoriteVariants,
    view: sessionPending ? 'loading' : queryView,
    retry: productsQuery.refetch,
    adding,
    addError,
    toggleProduct,
    selectVariant,
    forgetVariant,
    toggleFavorite,
    toggleVariantFavorite,
    addToList,
    saveSelectionForLogin,
  };
}
