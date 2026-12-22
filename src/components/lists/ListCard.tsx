'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { List } from '@/hooks/useListsManagement';
import { Trash2, ChevronRight, ClipboardList } from 'lucide-react';

interface ListCardProps {
  list: List;
  onDelete: (listId: string, listName: string) => void;
}

export default function ListCard({ list, onDelete }: ListCardProps) {
  const t = useTranslations('lists');

  return (
    <div className="group relative h-full flex flex-col rounded-2xl border border-slate-200/80 bg-white/90 backdrop-blur-sm shadow-sm hover:shadow-md transition-all">
      <Link
        href={`/lists/${list.id}`}
        className="flex-1 p-5 sm:p-6 flex flex-col items-center justify-center"
      >
        <ClipboardList
          className="mb-3 size-12 sm:size-14 text-primary group-hover:scale-105 transition-transform duration-300"
          aria-hidden="true"
        />
        <h3 className="font-semibold text-lg sm:text-xl text-center leading-tight mb-2 text-slate-900 group-hover:text-primary transition-colors">
          {list.name}
        </h3>
        <div className="flex items-center gap-1.5 bg-slate-100 text-slate-600 px-3 py-1.5 rounded-full border border-slate-200">
          <span className="text-[11px] font-medium uppercase tracking-wide">
            {t('listCard.itemCount', { count: list._count.items })}
          </span>
          <ChevronRight size={12} className="text-slate-500" />
        </div>
      </Link>

      <button
        onClick={(e) => {
          e.preventDefault();
          onDelete(list.id, list.name);
        }}
        className="absolute top-3 right-3 p-2 bg-rose-50 text-rose-500 rounded-full opacity-0 group-hover:opacity-100 transition-all hover:bg-rose-500 hover:text-white"
        title={t('listCard.deleteList')}
      >
        <Trash2 size={16} />
      </button>
    </div>
  );
}
