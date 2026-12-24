'use client';

import { ShoppingCart } from 'lucide-react';
import { useState } from 'react';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useListsManagement } from '@/hooks/useListsManagement';
import ListCard from '@/components/lists/ListCard';
import CreateListModal from '@/components/lists/CreateListModal';
import FamilySwitchTabs from '@/components/family/FamilySwitchTabs';
import LoadFailed from '@/components/ui/LoadFailed';
import { openModalFromTrigger } from '@/components/ui/Modal';

export default function ListsPage() {
  const { data: session } = useSession();
  const { lists, view, retry, createList, deleteList } = useListsManagement();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const t = useTranslations('lists');
  const tCommon = useTranslations('common');

  if (view === 'loading' || !session?.user) {
    return (
      <div role="status" className="min-h-screen flex items-center justify-center">
        <ShoppingCart className="size-10 animate-bounce text-gray-500" aria-hidden="true" />
        <span className="sr-only">{tCommon('loading')}</span>
      </div>
    );
  }

  return (
    <div className="pb-8">
      <div className="mb-7">
        <h1 className="text-3xl sm:text-4xl font-semibold mb-2 text-slate-900 tracking-tight">
          {t('listsPage.title')}
        </h1>
        <p className="text-slate-600 font-normal">{t('listsPage.subtitle')}</p>
      </div>

      <FamilySwitchTabs current="personal" />

      {view === 'failed' ? (
        <LoadFailed onRetry={retry} />
      ) : (
        // One column when enlarged text leaves two of them no room for a word.
        <div className="@container">
          <div className="grid grid-cols-2 @max-[15rem]:grid-cols-1 xs:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {lists.map((list) => (
              <ListCard key={list.id} list={list} onDelete={deleteList} />
            ))}

            <button
              onClick={openModalFromTrigger(() => setShowCreateModal(true))}
              className="rounded-2xl border border-dashed border-slate-300 p-6 flex flex-col items-center justify-center gap-3 min-h-[160px] bg-white/90 hover:border-primary hover:bg-white shadow-sm hover:shadow-md group transition-all"
            >
              <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center group-hover:bg-primary group-hover:text-white transition-colors">
                <span className="text-2xl font-bold">+</span>
              </div>
              <span className="font-medium text-sm text-slate-800 text-center">
                {t('listsPage.newList')}
              </span>
            </button>
          </div>
        </div>
      )}

      {showCreateModal && (
        <CreateListModal onClose={() => setShowCreateModal(false)} onCreate={createList} />
      )}
    </div>
  );
}
