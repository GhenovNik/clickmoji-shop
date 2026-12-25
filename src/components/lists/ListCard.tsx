'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Trash2, ChevronRight, ClipboardList } from 'lucide-react';

interface ListCardProps {
  list: { id: string; name: string; _count: { items: number } };
  /** Absent: this person may not delete the list. */
  onDelete?: (listId: string, listName: string) => void;
  /** Where the lists of this kind open. */
  path?: string;
  /** Instead of the number of items. */
  status?: string;
  /** One more line under the name. */
  note?: string;
}

export default function ListCard({ list, onDelete, path = '/lists', status, note }: ListCardProps) {
  const t = useTranslations('lists');

  return (
    <div className="group relative h-full flex flex-col rounded-2xl border border-slate-200/80 bg-white/90 backdrop-blur-sm shadow-sm hover:shadow-md transition-all">
      <Link
        href={`${path}/${list.id}`}
        className="flex-1 p-5 sm:p-6 flex flex-col items-center justify-center"
      >
        <ClipboardList
          className="mb-3 size-12 sm:size-14 text-primary group-hover:scale-105 transition-transform duration-300"
          aria-hidden="true"
        />
        <h3 className="font-semibold text-lg sm:text-xl text-center leading-tight mb-2 line-clamp-3 wrap-anywhere text-slate-900 group-hover:text-primary transition-colors">
          {list.name}
        </h3>
        {note && (
          <p className="mb-2 line-clamp-3 text-center text-sm leading-snug text-slate-600 wrap-anywhere">
            {note}
          </p>
        )}
        <div className="flex items-center gap-1.5 bg-slate-100 text-slate-600 px-3 py-1.5 rounded-full border border-slate-200">
          <span className="text-[11px] font-medium uppercase tracking-wide">
            {status ?? t('listCard.itemCount', { count: list._count.items })}
          </span>
          <ChevronRight size={12} className="text-slate-500" />
        </div>
      </Link>

      {onDelete && (
        <button
          onClick={(e) => {
            e.preventDefault();
            onDelete(list.id, list.name);
          }}
          // Hidden until the pointer comes only where every pointer can hover.
          className="group/delete absolute top-1.5 right-1.5 flex size-11 items-center justify-center rounded-full transition-opacity focus-visible:outline-none [@media(hover:hover)_and_(not_(any-pointer:coarse))]:not-group-hover:not-focus-visible:opacity-0"
          title={t('listCard.deleteList')}
        >
          <span className="flex size-8 items-center justify-center rounded-full bg-rose-50 text-rose-500 transition-colors group-hover/delete:bg-rose-500 group-hover/delete:text-white group-focus-visible/delete:ring-2 group-focus-visible/delete:ring-rose-500 group-focus-visible/delete:ring-offset-2">
            <Trash2 size={16} aria-hidden="true" />
          </span>
        </button>
      )}
    </div>
  );
}
