import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';

export type CatalogCategory = {
  id: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
  emoji: string;
  isCustom: boolean;
  imageUrl: string | null;
  order: number;
  _count?: { products: number };
};

async function fetchCatalogCategories(): Promise<CatalogCategory[]> {
  const response = await fetch('/api/categories');
  if (!response.ok) throw new Error('Failed to fetch categories');

  const categories: unknown = await response.json();
  if (!Array.isArray(categories)) throw new Error('Invalid categories response');
  return categories;
}

export function useCatalogCategories(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.categories(),
    queryFn: fetchCatalogCategories,
    enabled: options?.enabled ?? true,
  });
}
