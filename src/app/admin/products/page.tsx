'use client';

import { Suspense, useState, useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { ProductRefusal, useProducts } from '@/hooks/admin/useProducts';
import ProductForm, {
  type FormData,
  type ProductFormHandle,
} from '@/components/admin/products/ProductForm';
import ProductsTable from '@/components/admin/products/ProductsTable';
import BulkImportModal from '@/components/admin/products/BulkImportModal';
import { openModalFromTrigger } from '@/components/ui/Modal';
import { localizedName } from '@/lib/catalog-name';
import { PENDING_EMOJI_API, PendingEmojiActions } from '@/components/products/PendingEmojiActions';
import { TableRowSkeleton } from '@/components/ui/Skeleton';

interface Category {
  id: string;
  name: string;
  emoji: string;
  isCustom: boolean;
  imageUrl: string | null;
}

interface Product {
  id: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
  isCustom: boolean;
  imageUrl: string | null;
  categoryId: string;
  category: {
    id: string;
    name: string;
    emoji: string;
  };
}

const fetchCategoriesAPI = async (): Promise<Category[]> => {
  const res = await fetch('/api/categories');
  if (!res.ok) throw new Error('Failed to fetch categories');
  return res.json();
};

type PendingResult = {
  products: Array<{ id: string; name: string; nameEn: string }>;
  available: boolean;
  previews: Record<string, { imageUrl?: string; attempted?: true }>;
};

function usePendingEmoji(scope?: string) {
  return useQuery({
    queryKey: ['products', 'pending-emoji', scope],
    queryFn: async (): Promise<PendingResult> => {
      const url =
        scope === undefined
          ? PENDING_EMOJI_API
          : `${PENDING_EMOJI_API}?scope=${encodeURIComponent(scope)}`;
      const response = await fetch(url, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      return data;
    },
    retry: false,
  });
}

function ScopedProducts({ scope }: { scope: string }) {
  const t = useTranslations('admin');
  const locale = useLocale();
  const { data, isLoading, isError, refetch } = usePendingEmoji(scope);

  return (
    <main className="container mx-auto space-y-4 px-4 py-8">
      <Link href="/admin/products" className="text-blue-600 underline">
        {t('productsPage.title')}
      </Link>
      <h1 className="text-2xl font-bold">{t('productsPage.pendingScoped')}</h1>
      {isLoading && <p role="status">{t('productsPage.pendingLoading')}</p>}
      {isError && <p role="alert">{t('productsPage.pendingScopeFailed')}</p>}
      {data?.products.length === 0 && <p>{t('productsPage.pendingEmpty')}</p>}
      {data?.products.map((product) => {
        const name = localizedName(product, locale);
        return (
          <div key={product.id} className="rounded-lg border p-4">
            <p className="mb-2 font-semibold">{name}</p>
            <PendingEmojiActions
              offer={{
                scope,
                available: data.available,
                reason: data.available ? null : 'provider',
              }}
              productId={product.id}
              name={name}
              preview={data.previews[product.id]}
              onSaved={() => void refetch()}
            />
          </div>
        );
      })}
    </main>
  );
}

export default function AdminProductsPage() {
  return (
    <Suspense>
      <ProductsScreen />
    </Suspense>
  );
}

function ProductsScreen() {
  const scope = useSearchParams().get('emojiScope');
  return scope === null ? <CatalogProducts /> : <ScopedProducts key={scope} scope={scope} />;
}

function CatalogProducts() {
  const t = useTranslations('admin');
  const locale = useLocale();
  const pending = usePendingEmoji();
  const [showForm, setShowForm] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [scrollToProductId, setScrollToProductId] = useState<string | null>(null);
  const [showBulkImport, setShowBulkImport] = useState(false);

  const formRef = useRef<HTMLDivElement>(null);
  const productFormRef = useRef<ProductFormHandle>(null);
  const { products, loading, createProduct, updateProduct, deleteProduct, fetchProducts } =
    useProducts();

  const { data: categories = [] } = useQuery({
    queryKey: ['categories'],
    queryFn: fetchCategoriesAPI,
  });

  // Auto-scroll to product after save
  useEffect(() => {
    if (scrollToProductId) {
      const element = document.getElementById(`product-${scrollToProductId}`);
      if (element) {
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        element.classList.add('ring-4', 'ring-blue-500');
        setTimeout(() => {
          element.classList.remove('ring-4', 'ring-blue-500');
        }, 2000);
      }
      setScrollToProductId(null);
    }
  }, [scrollToProductId, products]);

  const handleSubmit = async (formData: FormData, imageUrl?: string) => {
    const savedProductId = editingProduct?.id;

    try {
      let savedProduct;

      if (editingProduct) {
        savedProduct = await updateProduct(editingProduct.id, formData, imageUrl);
      } else {
        savedProduct = await createProduct(formData, imageUrl);
      }

      resetForm();

      if (savedProductId || savedProduct.id) {
        setScrollToProductId(savedProductId || savedProduct.id);
      }
    } catch (error) {
      console.error('Error saving product:', error);
      alert(error instanceof ProductRefusal ? error.message : t('productsPage.saveFailed'));
    }
  };

  const handleEdit = (product: Product) => {
    if (product.id !== editingProduct?.id) {
      if (productFormRef.current?.canClose() === false) return;
      setEditingProduct(product);
      setShowForm(true);
    }

    setTimeout(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteProduct(id);
    } catch (error) {
      console.error('Error deleting product:', error);
      alert(error instanceof ProductRefusal ? error.message : t('productsPage.deleteFailed'));
    }
  };

  const resetForm = () => {
    setEditingProduct(null);
    setShowForm(false);
  };

  const closeForm = () => {
    if (productFormRef.current?.canClose() !== false) resetForm();
  };

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="container mx-auto px-4 py-8">
        <div className="mb-8">
          <Link
            href="/admin"
            className="text-blue-600 hover:text-blue-700 text-sm mb-4 inline-block"
          >
            {t('shared.backToAdmin')}
          </Link>
          <div className="flex flex-col gap-4">
            <h1 className="text-3xl sm:text-4xl font-bold text-gray-900">
              {t('productsPage.title')}
            </h1>
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                onClick={openModalFromTrigger(() => setShowBulkImport(true))}
                className="flex-1 sm:flex-none bg-purple-600 hover:bg-purple-700 text-white px-6 py-2 rounded-lg font-semibold transition-colors whitespace-nowrap"
              >
                {t('productsPage.bulkImport')}
              </button>
              <button
                onClick={showForm ? closeForm : () => setShowForm(true)}
                className="flex-1 sm:flex-none bg-blue-600 hover:bg-blue-700 text-white px-6 py-2 rounded-lg font-semibold transition-colors whitespace-nowrap"
              >
                {showForm ? t('shared.cancel') : t('shared.add')}
              </button>
            </div>
          </div>
        </div>

        {showForm && (
          <div ref={formRef} className="bg-white p-6 rounded-xl shadow-md mb-8">
            <h2 className="text-2xl font-bold mb-4">
              {editingProduct ? t('productsPage.editProduct') : t('productsPage.newProduct')}
            </h2>
            <ProductForm
              key={editingProduct ? `product:${editingProduct.id}` : 'new-product'}
              ref={productFormRef}
              product={editingProduct}
              categories={categories}
              onSubmit={handleSubmit}
              onCancel={closeForm}
            />
          </div>
        )}

        <section
          className="mb-8 space-y-3 rounded-xl bg-white p-6 shadow-md"
          aria-labelledby="pending-emoji"
        >
          <h2 id="pending-emoji" className="text-2xl font-bold">
            {t('productsPage.pendingTitle')}
          </h2>
          {pending.isLoading && <p role="status">{t('productsPage.pendingLoading')}</p>}
          {pending.isError && <p role="alert">{t('productsPage.pendingLoadFailed')}</p>}
          {pending.data?.products.length === 0 && <p>{t('productsPage.pendingEmpty')}</p>}
          {pending.data?.products.map((product) => {
            const editable = products.find(({ id }) => id === product.id);
            return (
              <div key={product.id} className="flex items-center justify-between gap-4">
                <span>{localizedName(product, locale)}</span>
                <button
                  type="button"
                  className="text-blue-600 underline disabled:opacity-50"
                  disabled={!editable}
                  onClick={() => editable && handleEdit(editable)}
                >
                  {t('productsPage.editProduct')}
                </button>
              </div>
            );
          })}
        </section>

        {loading ? (
          <div className="bg-white rounded-xl shadow-md overflow-hidden">
            <table className="w-full">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                    {t('columns.icon')}
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                    {t('columns.name')}
                  </th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                    {t('columns.category')}
                  </th>
                  <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                    {t('columns.actions')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {Array.from({ length: 8 }).map((_, i) => (
                  <TableRowSkeleton key={i} columns={4} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <ProductsTable products={products} onEdit={handleEdit} onDelete={handleDelete} />
        )}

        {showBulkImport && (
          <BulkImportModal
            onClose={() => setShowBulkImport(false)}
            onImportComplete={fetchProducts}
          />
        )}
      </div>
    </div>
  );
}
