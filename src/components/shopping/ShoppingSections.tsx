'use client';

import { ChevronDown, ChevronUp, LayoutGrid, List } from 'lucide-react';
import { useTranslations } from 'next-intl';
import ShoppingCategoryGroup from '@/components/shopping/ShoppingCategoryGroup';
import ShoppingListItem from '@/components/shopping/ShoppingListItem';
import type { useShoppingListFocus } from '@/hooks/useShoppingListFocus';
import type { Item } from '@/hooks/useShoppingListItems';
import type { useShoppingListPresentation } from '@/hooks/useShoppingListPresentation';
import { cn } from '@/lib/utils';

// Group products by category for the shopping view.
function groupItemsByCategory(items: Item[]) {
  const grouped: Record<string, { category: Item['product']['category']; items: Item[] }> = {};
  for (const item of items) {
    const { category } = item.product;
    (grouped[category.name] ??= { category, items: [] }).items.push(item);
  }
  // Preserve the catalog-defined category order.
  return Object.values(grouped).sort((a, b) => a.category.order - b.category.order);
}

interface ShoppingSectionsProps {
  listId: string;
  items: Item[];
  /** Both hooks belong to the page: they are ready before the items arrive. */
  presentation: ReturnType<typeof useShoppingListPresentation>;
  focus: ReturnType<typeof useShoppingListFocus>;
  onToggle: (itemId: string) => void | Promise<void>;
  onRemove: (itemId: string) => void | Promise<void>;
  onUpdateNote?: (itemId: string, note: string) => void | Promise<void>;
  isItemBusy: (itemId: string) => boolean;
  isPurchaseDisabled: (itemId: string) => boolean;
  readOnly?: boolean;
}

/** What is to buy and what is bought: the same for a personal list and for a list of the family. */
export default function ShoppingSections({
  listId,
  items,
  presentation: { view, collapsed, setView, toggleGroup, expandGroups },
  focus: { rememberFocus, registerTarget, isFocusTarget },
  onToggle,
  onRemove,
  onUpdateNote,
  isItemBusy,
  isPurchaseDisabled,
  readOnly,
}: ShoppingSectionsProps) {
  const t = useTranslations('lists');
  if (items.length === 0) return null;

  const handleToggle = async (itemId: string) => {
    const item = items.find((entry) => entry.id === itemId);
    if (item && isFocusTarget(itemId)) {
      // A focused circle must remain reachable when it moves into a folded
      // section. The existing list-level intent still owns focus restoration.
      expandGroups([
        `${listId}:${item.isPurchased ? 'pending' : 'purchased'}:${item.product.category.name}`,
        ...(!item.isPurchased ? [`${listId}:purchased`] : []),
      ]);
    }
    try {
      await onToggle(itemId);
    } catch (error) {
      // The mutation hook has already reconciled the cache. Consume the rejected
      // UI action; focus follows DOM commits, never the network promise.
      console.error('Error toggling purchased item:', error);
    }
  };

  const purchasedItems = items.filter((item) => item.isPurchased);
  const groupedPendingItems = groupItemsByCategory(items.filter((item) => !item.isPurchased));
  const groupedPurchasedItems = groupItemsByCategory(purchasedItems);
  const purchasedKey = `${listId}:purchased`;
  const purchasedExpanded = !collapsed.includes(purchasedKey);
  const PurchasedChevron = purchasedExpanded ? ChevronUp : ChevronDown;

  const renderGroups = (groups: typeof groupedPendingItems, purchased: boolean) =>
    groups.map((group) => {
      const key = `${listId}:${purchased ? 'purchased' : 'pending'}:${group.category.name}`;
      const groupView = purchased ? 'list' : view;
      return (
        <ShoppingCategoryGroup
          key={key}
          category={group.category}
          count={group.items.length}
          expanded={!collapsed.includes(key)}
          onToggle={() => toggleGroup(key)}
          view={groupView}
          purchased={purchased}
        >
          {group.items.map((item) => (
            <ShoppingListItem
              key={item.id}
              item={item}
              view={groupView}
              busy={isItemBusy(item.id)}
              purchaseDisabled={isPurchaseDisabled(item.id)}
              onToggle={handleToggle}
              toggleButtonRef={(node) => registerTarget(item.id, node)}
              onToggleFocus={(event) => rememberFocus(item.id, event.currentTarget)}
              onRemove={onRemove}
              onUpdateNote={onUpdateNote}
              readOnly={readOnly}
            />
          ))}
        </ShoppingCategoryGroup>
      );
    });

  return (
    <>
      <section
        aria-labelledby="shopping-to-buy"
        // Compact list: 2px between the heading and the groups keeps seven items above
        // the bottom navigation at 375x812; grid keeps its 4px rhythm.
        className={cn(
          'mb-3 rounded-2xl bg-white/30 p-1',
          view === 'list' ? 'space-y-0.5' : 'space-y-1'
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h2 id="shopping-to-buy" className="text-xl font-semibold text-gray-900">
            {t('listPage.toBuy')}
          </h2>
          <div
            role="group"
            aria-label={t('listPage.viewLabel')}
            className="inline-flex rounded-lg bg-white/60 p-0.5"
          >
            {(['list', 'grid'] as const).map((option) => {
              const Icon = option === 'list' ? List : LayoutGrid;
              return (
                <button
                  key={option}
                  type="button"
                  aria-label={t(option === 'list' ? 'listPage.listView' : 'listPage.gridView')}
                  aria-pressed={view === option}
                  onClick={() => setView(option)}
                  className={`flex min-h-9 min-w-9 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${view === option ? 'bg-primary/10 text-primary shadow-sm' : 'text-muted-foreground hover:bg-white'}`}
                >
                  <Icon size={18} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </div>
        {renderGroups(groupedPendingItems, false)}
      </section>

      {purchasedItems.length > 0 && (
        <section className="mb-3 rounded-2xl bg-green-50/80 p-2 space-y-2">
          <h2>
            <button
              type="button"
              aria-expanded={purchasedExpanded}
              aria-controls="shopping-purchased"
              title={t(purchasedExpanded ? 'listPage.collapseGroup' : 'listPage.expandGroup')}
              onClick={() => toggleGroup(purchasedKey)}
              className="flex w-full items-center justify-between min-h-9 gap-2 px-1 text-left text-lg font-semibold text-gray-900 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              {t('listPage.purchased', { count: purchasedItems.length })}
              <PurchasedChevron size={18} aria-hidden="true" />
            </button>
          </h2>
          <div id="shopping-purchased" className="space-y-2">
            {purchasedExpanded && renderGroups(groupedPurchasedItems, true)}
          </div>
        </section>
      )}
    </>
  );
}
