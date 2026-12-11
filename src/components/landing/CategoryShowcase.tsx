'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import { LocalizedName } from '@/components/ui/LocalizedName';
import { useCatalogCategories } from '@/hooks/useCatalogCategories';
import { namesOf } from '@/lib/catalog-name';

export default function CategoryShowcase() {
  const { data: categories } = useCatalogCategories();
  const locale = useLocale();
  const t = useTranslations('catalog.categories');

  if (!categories?.length) return null;

  return (
    <section aria-labelledby="landing-categories" className="mx-auto max-w-5xl space-y-4">
      <h2 id="landing-categories" className="font-heading text-xl font-bold text-foreground">
        {t('title')}
      </h2>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">
        {categories.map((category) => (
          <li key={category.id}>
            <Link
              href={`/categories/${category.id}/products`}
              className="flex h-full flex-col items-center gap-2 rounded-2xl border border-border bg-card px-2 py-3 text-center text-sm font-semibold shadow-soft hover:bg-accent"
            >
              <CategoryIcon
                category={category}
                label=""
                size={56}
                imageClassName="size-14 object-contain"
                emojiClassName="flex size-14 items-center justify-center text-4xl leading-none"
              />
              <LocalizedName names={namesOf(category)} locale={locale} primaryOnly />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
