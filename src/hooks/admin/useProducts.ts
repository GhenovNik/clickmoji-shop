import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { PictureEdit } from '@/lib/picture-storage';
import type { MainImageVersion } from '@/lib/product-main-image-version';

export interface Product {
  id: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
  isCustom: boolean;
  imageUrl: string | null;
  imageTextLocale?: string | null;
  updatedAt?: string;
  localizedImages?: unknown;
  categoryId: string;
  variants?: ProductVariant[];
  category: {
    id: string;
    name: string;
    emoji: string;
    isCustom: boolean;
    imageUrl: string | null;
  };
}

export interface ProductVariant {
  id: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
}

interface ProductInput {
  name: string;
  nameEn: string;
  nameEs?: string | null;
  categoryId: string;
  isCustom: boolean;
  imageUrl: string;
  imageTextLocale?: string | null;
  mainImageBaseline?: MainImageVersion | null;
  // An edit of the picture languages the admin touched (`null` removes one); see `PictureEdit`.
  localizedImages?: PictureEdit;
  variants?: Array<Partial<ProductVariant>>;
}

// The picture is kept only while the custom-image flag is on. An unchecked flag clears the main
// address, its text language and every language picture the form passes (each is turned into an
// explicit removal, whatever picture is passed); the stored files are not deleted (AGE-1620). A
// language that is not in the edit is left as stored, never cleared by omission.
const pictureFields = (data: ProductInput, imageUrl?: string) =>
  data.isCustom
    ? { isCustom: true, imageUrl: imageUrl || null }
    : {
        isCustom: false,
        imageUrl: null,
        imageTextLocale: null,
        localizedImages: Object.fromEntries(
          Object.keys(data.localizedImages ?? {}).map((language) => [language, null])
        ),
      };

// API functions
const fetchProductsAPI = async (): Promise<Product[]> => {
  const res = await fetch('/api/products');
  if (!res.ok) throw new Error('Failed to fetch products');
  return res.json();
};

const createProductAPI = async (data: ProductInput, imageUrl?: string) => {
  const { mainImageBaseline: _mainImageBaseline, ...fields } = data;
  const res = await fetch('/api/products', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...fields,
      ...pictureFields(data, imageUrl),
      variants: data.variants || [],
    }),
  });
  await requireSuccess(res, 'Failed to create product');
  return res.json();
};

export class ProductRefusal extends Error {}

async function requireSuccess(res: Response, fallback: string) {
  if (res.ok) return;
  if (res.status === 409 || res.status === 404) {
    const body = await res.json().catch(() => null);
    if (typeof body?.error === 'string' && body.error) throw new ProductRefusal(body.error);
  }
  throw new Error(fallback);
}

const updateProductAPI = async (id: string, data: ProductInput, imageUrl?: string) => {
  const {
    mainImageBaseline,
    isCustom: _isCustom,
    imageUrl: _imageUrl,
    imageTextLocale,
    ...fields
  } = data;
  const mainImage =
    mainImageBaseline === null
      ? {}
      : {
          imageTextLocale: mainImageBaseline ? (imageTextLocale ?? null) : imageTextLocale,
          ...pictureFields(data, imageUrl),
          mainImageBaseline,
        };
  const res = await fetch(`/api/products/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...fields,
      ...mainImage,
      variants: data.variants || [],
    }),
  });
  await requireSuccess(res, 'Failed to update product');
  return res.json();
};

const deleteProductAPI = async (id: string) => {
  const res = await fetch(`/api/products/${id}`, {
    method: 'DELETE',
  });
  await requireSuccess(res, 'Failed to delete product');
  return res.json();
};

// React Query Hook
export function useProducts() {
  const queryClient = useQueryClient();
  const t = useTranslations('admin');

  // Query for fetching products
  const {
    data: products = [],
    isLoading: loading,
    refetch: fetchProducts,
  } = useQuery({
    queryKey: ['products'],
    queryFn: fetchProductsAPI,
  });

  // Mutation for creating product
  const createMutation = useMutation({
    mutationFn: ({ data, imageUrl }: { data: ProductInput; imageUrl?: string }) =>
      createProductAPI(data, imageUrl),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });

  // Mutation for updating product
  const updateMutation = useMutation({
    mutationFn: ({ id, data, imageUrl }: { id: string; data: ProductInput; imageUrl?: string }) =>
      updateProductAPI(id, data, imageUrl),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });

  // Mutation for deleting product
  const deleteMutation = useMutation({
    mutationFn: deleteProductAPI,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });

  // Wrapper functions to maintain API compatibility
  const createProduct = async (productData: ProductInput, imageUrl?: string) => {
    return createMutation.mutateAsync({ data: productData, imageUrl });
  };

  const updateProduct = async (id: string, productData: ProductInput, imageUrl?: string) => {
    return updateMutation.mutateAsync({ id, data: productData, imageUrl });
  };

  const deleteProduct = async (id: string) => {
    if (!confirm(t('useProducts.confirmDelete'))) {
      return false;
    }
    await deleteMutation.mutateAsync(id);
    return true;
  };

  return {
    products,
    loading,
    fetchProducts,
    createProduct,
    updateProduct,
    deleteProduct,
  };
}
