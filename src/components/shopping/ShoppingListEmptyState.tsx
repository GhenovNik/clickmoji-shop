'use client';

import { ShoppingCart, ClipboardList } from 'lucide-react';
import { useEffect, useRef } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { shortenListName } from '@/lib/list-name';

interface ShoppingListEmptyStateProps {
  listName: string;
  onImport?: () => void;
  /** Guests cannot use text import, so the page hides the action for them. */
  showImport?: boolean;
  /** Where the lists of this kind are, and where products are added to this one. */
  listsHref?: string;
  addHref?: string;
  subtitle?: string;
  /** The purchase of this list was completed here a moment ago. */
  finished?: { title: string; subtitle: string };
}

export default function ShoppingListEmptyState({
  listName,
  onImport,
  showImport = true,
  listsHref = '/lists',
  addHref = '/categories',
  subtitle,
  finished,
}: ShoppingListEmptyStateProps) {
  const t = useTranslations('lists');
  const isFinished = Boolean(finished);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // The button of the completion is gone with the items: the focus goes to the result of it.
  useEffect(() => {
    if (isFinished) titleRef.current?.focus();
  }, [isFinished]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-6">
      <div className="max-w-2xl mx-auto">
        <div className="mb-6 hidden sm:flex items-center justify-between gap-4">
          <Link
            href={listsHref}
            className="inline-flex items-center gap-2 text-blue-600 hover:text-blue-800 font-medium"
          >
            <span>←</span>
            <span>{t('emptyState.backToLists')}</span>
          </Link>
        </div>

        <div
          className="flex items-center justify-center"
          style={{ minHeight: 'calc(100vh - 200px)' }}
        >
          <div className="text-center">
            <ShoppingCart className="mx-auto mb-4 size-20 text-gray-400" aria-hidden="true" />
            <h1
              ref={titleRef}
              tabIndex={finished ? -1 : undefined}
              className="text-3xl font-bold mb-4 text-gray-900 wrap-anywhere focus:outline-none"
            >
              {finished?.title ?? t('emptyState.title', { listName: shortenListName(listName) })}
            </h1>
            <p className="text-gray-700 mb-8 wrap-anywhere">
              {finished?.subtitle ?? subtitle ?? t('emptyState.subtitle')}
            </p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
              <Link
                href={addHref}
                className="inline-block bg-blue-600 hover:bg-blue-700 text-white px-8 py-3 rounded-xl font-semibold transition-colors"
              >
                {t('emptyState.addProducts')}
              </Link>
              {showImport && (
                <button
                  onClick={onImport}
                  className="inline-flex items-center justify-center gap-2 bg-gradient-to-r from-green-500 to-teal-600 hover:from-green-600 hover:to-teal-700 text-white px-8 py-3 rounded-xl font-semibold transition-all"
                >
                  <ClipboardList className="size-5 shrink-0" aria-hidden="true" />
                  <span>{t('emptyState.importFromText')}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
