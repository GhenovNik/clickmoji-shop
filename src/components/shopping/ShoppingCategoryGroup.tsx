'use client';

import { useId, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import type { Item } from '@/hooks/useShoppingListItems';
import type { ShoppingView } from '@/hooks/useShoppingListPresentation';
import { namesOf } from '@/lib/catalog-name';
import { LocalizedName } from '@/components/ui/LocalizedName';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import { cn } from '@/lib/utils';

type Props = {
  category: Item['product']['category'];
  count: number;
  expanded: boolean;
  onToggle: () => void;
  view: ShoppingView;
  purchased: boolean;
  children: ReactNode;
};

export default function ShoppingCategoryGroup({
  category,
  count,
  expanded,
  onToggle,
  view,
  purchased,
  children,
}: Props) {
  const id = useId();
  const locale = useLocale();
  const t = useTranslations('lists');
  const Chevron = expanded ? ChevronUp : ChevronDown;

  return (
    <section
      className={cn(
        '@container rounded-xl p-0.5 bg-indigo-100/60',
        view === 'list' && 'p-px',
        purchased && 'bg-green-100/50'
      )}
    >
      <h3>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          title={t(expanded ? 'listPage.collapseGroup' : 'listPage.expandGroup')}
          onClick={onToggle}
          className="flex w-full items-center gap-2 min-h-6 px-1 text-left text-sm font-medium text-gray-700 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <CategoryIcon
            category={category}
            label=""
            size={20}
            imageClassName="h-5 w-5 shrink-0 object-contain"
            fallbackClassName="h-5 w-5 shrink-0 rounded-md"
          />
          <LocalizedName
            names={namesOf(category)}
            locale={locale}
            primaryOnly
            // Compact list only: one 16px line, so the group header is 24px (measured on the
            // candidate) and the three pending groups keep the seven items above the bottom
            // navigation at 375x812. The English line used to make the header two lines (28px).
            className={cn('min-w-0 flex-1 truncate', view === 'list' && 'leading-4')}
            suffix={` (${count})`}
          />
          <Chevron size={18} aria-hidden="true" />
        </button>
      </h3>
      <div
        id={id}
        className={cn('grid items-start gap-1', view === 'grid' && 'grid-cols-2 md:grid-cols-3')}
      >
        {expanded && children}
      </div>
    </section>
  );
}
