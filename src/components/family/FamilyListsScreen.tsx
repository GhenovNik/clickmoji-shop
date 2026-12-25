'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ShoppingCart } from 'lucide-react';
import CreateListModal from '@/components/lists/CreateListModal';
import ListCard from '@/components/lists/ListCard';
import LoadFailed from '@/components/ui/LoadFailed';
import { openModalFromTrigger } from '@/components/ui/Modal';
import { useFamily, useFamilyErrorText, useFamilyRefusal } from '@/hooks/family/useFamily';
import { useFamilyLists } from '@/hooks/family/useFamilyLists';
import type { FamilyListSummary } from '@/lib/family/lists';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import FamilyNotice from './FamilyNotice';
import FamilySwitchTabs from './FamilySwitchTabs';
import { useBuyerText } from './actor';

const GRID =
  'grid grid-cols-2 @max-[15rem]:grid-cols-1 xs:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4';

/** The lists of the family: what is prepared and what is to buy, then what is completed. */
export default function FamilyListsScreen() {
  const t = useTranslations('family');
  const tLists = useTranslations('lists.listsPage');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const { allowed, family, failed, retry } = useFamily();
  const lists = useFamilyLists(family?.membership ?? null);
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  const buyerText = useBuyerText();
  const [showCreateModal, setShowCreateModal] = useState(false);

  if (!allowed || family === null) {
    return <FamilyNotice>{t(allowed ? 'errors.notFound' : 'errors.off')}</FamilyNotice>;
  }
  if (!failed && !lists.failed && (!family || !lists.lists)) {
    return (
      <div role="status" className="min-h-screen flex items-center justify-center">
        <ShoppingCart className="size-10 animate-bounce text-gray-500" aria-hidden="true" />
        <span className="sr-only">{tCommon('loading')}</span>
      </div>
    );
  }

  const refused = (error: unknown) => {
    refuse(error);
    alert(errorText(error));
  };
  const createList = async (name: string) => {
    try {
      const id = await lists.create(name);
      router.push(`${FAMILY_LISTS_PATH}/${id}`);
      return true;
    } catch (error) {
      refused(error);
      return false;
    }
  };
  const deleteList = async (listId: string, listName: string) => {
    if (!confirm(t('lists.deleteConfirm', { listName }))) return;
    await lists.remove(listId).catch(refused);
  };
  const card = (list: FamilyListSummary) => (
    <ListCard
      key={list.id}
      list={{ id: list.id, name: list.name, _count: { items: list.itemCount } }}
      path={FAMILY_LISTS_PATH}
      status={
        list.state === 'draft'
          ? t('lists.draft')
          : t('lists.progress', { bought: list.boughtCount, total: list.itemCount })
      }
      note={list.assignee ? buyerText(list.assignee) : undefined}
      onDelete={list.canDelete ? deleteList : undefined}
    />
  );

  const all = lists.lists ?? [];
  const completed = all.filter(({ state }) => state === 'completed');
  return (
    <div className="pb-8">
      <div className="mb-7">
        <h1 className="text-3xl sm:text-4xl font-semibold mb-2 text-slate-900 tracking-tight">
          {t('lists.title')}
        </h1>
        <p className="text-slate-600 font-normal wrap-anywhere">{family?.name}</p>
      </div>
      <FamilySwitchTabs current="family" />

      {!family || !lists.lists ? (
        <LoadFailed onRetry={failed ? retry : lists.retry} />
      ) : (
        <div className="@container">
          <div className={GRID}>
            {all.filter(({ state }) => state !== 'completed').map(card)}
            <button
              type="button"
              onClick={openModalFromTrigger(() => setShowCreateModal(true))}
              className="rounded-2xl border border-dashed border-slate-300 p-6 flex flex-col items-center justify-center gap-3 min-h-[160px] bg-white/90 hover:border-primary hover:bg-white shadow-sm hover:shadow-md group transition-all"
            >
              <span className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center group-hover:bg-primary group-hover:text-white transition-colors text-2xl font-bold">
                +
              </span>
              <span className="font-medium text-sm text-slate-800 text-center">
                {tLists('newList')}
              </span>
            </button>
          </div>
          {completed.length > 0 && (
            <section aria-labelledby="family-completed" className="mt-8">
              <h2 id="family-completed" className="mb-4 text-xl font-semibold text-slate-900">
                {t('lists.completed')}
              </h2>
              <div className={GRID}>{completed.map(card)}</div>
            </section>
          )}
        </div>
      )}

      {showCreateModal && (
        <CreateListModal onClose={() => setShowCreateModal(false)} onCreate={createList} />
      )}
    </div>
  );
}
