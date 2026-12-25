'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ClipboardList, ShoppingCart } from 'lucide-react';
import AccountSheet, { SheetButton, SheetError } from '@/components/account/AccountSheet';
import ImportListModal from '@/components/shopping/ImportListModal';
import ShoppingListEmptyState from '@/components/shopping/ShoppingListEmptyState';
import ShoppingSections from '@/components/shopping/ShoppingSections';
import LoadFailed from '@/components/ui/LoadFailed';
import { openModalFromTrigger } from '@/components/ui/Modal';
import { useFamily, useFamilyErrorText } from '@/hooks/family/useFamily';
import { useFamilyImport } from '@/hooks/family/useFamilyImport';
import { useFamilyList } from '@/hooks/family/useFamilyList';
import { isRefused } from '@/hooks/family/useFamilyLists';
import { useShoppingListFocus } from '@/hooks/useShoppingListFocus';
import type { Item } from '@/hooks/useShoppingListItems';
import { useShoppingListPresentation } from '@/hooks/useShoppingListPresentation';
import type { FamilyListView } from '@/lib/family/lists';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import FamilyNotice from './FamilyNotice';
import FamilyProductSearch from './FamilyProductSearch';
import PublishSheet from './PublishSheet';
import { useActorName, useBuyerText } from './actor';

const MAIN_BUTTON =
  'w-full bg-green-600 hover:bg-green-700 text-white px-4 py-4 rounded-xl font-bold text-lg wrap-long-words transition-colors shadow-lg disabled:opacity-60 disabled:cursor-wait';

function Buyers({ list }: { list: FamilyListView }) {
  const t = useTranslations('family.list');
  const actorName = useActorName();
  return (
    <div className="wrap-anywhere text-gray-700">
      <p className="font-semibold">
        {t('boughtOf', { bought: list.boughtCount, total: list.itemCount })}
      </p>
      {list.buyers.length > 0 && (
        <ul className="mt-1 text-[0.9375rem]">
          {list.buyers.map((buyer, index) => (
            <li key={buyer.id ?? `gone-${index}`}>{`${actorName(buyer)}: ${buyer.count}`}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The import window; mounted for one list and one membership, and gone with either of them. */
function FamilyImport({
  membership,
  list,
  family,
  onClose,
}: {
  membership: string;
  list: { id: string; name: string };
  family: string;
  onClose: () => void;
}) {
  const place = useFamilyImport(membership, { ...list, family });
  return <ImportListModal listId={list.id} isOpen onClose={onClose} place={place} />;
}

/** One list of the family in the present list screen: prepared, bought, completed. */
export default function FamilyListScreen({ listId }: { listId: string }) {
  const t = useTranslations('family');
  const tPage = useTranslations('lists.listPage');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const actorName = useActorName();
  const errorText = useFamilyErrorText();
  const buyerText = useBuyerText();
  const [choosing, setChoosing] = useState(false);
  // While the buyer is chosen, somebody may leave or join.
  const { allowed, family, failed, retry } = useFamily({ live: choosing });
  const membership = family?.membership ?? null;
  const { list, error, gone, ...actions } = useFamilyList(membership, listId);
  const focus = useShoppingListFocus();
  const presentation = useShoppingListPresentation();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState<'publish' | 'complete' | 'again' | null>(null);
  const [refusal, setRefusal] = useState<unknown>(null);
  // The list and the membership the import was opened for; for any other pair it is not open.
  const [importing, setImporting] = useState<string | null>(null);

  const noCategory = t('list.noCategory');
  const items = useMemo<Item[]>(
    () =>
      (list?.items ?? []).map((item) => ({
        ...item,
        product: {
          ...item.product,
          // The product is gone: its names stay, in a group of their own after the others.
          category: item.product.category ?? {
            name: noCategory,
            emoji: '',
            order: Number.MAX_SAFE_INTEGER,
          },
        },
      })),
    [list?.items, noCategory]
  );

  if (!allowed) return <FamilyNotice>{t('errors.off')}</FamilyNotice>;
  if (family === null || gone || isRefused(error)) {
    return <FamilyNotice>{t('errors.notFound')}</FamilyNotice>;
  }
  if (failed || error) {
    return (
      <div className="mx-auto max-w-2xl space-y-6 py-6">
        <Link href={FAMILY_LISTS_PATH} className="text-blue-600 hover:text-blue-800 font-medium">
          ← {tPage('backToLists')}
        </Link>
        <LoadFailed onRetry={failed ? retry : actions.retry} />
      </div>
    );
  }
  if (!family || !list) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-2xl">{tCommon('loading')}</div>
      </div>
    );
  }

  const run = async (action: NonNullable<typeof running>, request: () => Promise<void>) => {
    if (running) return;
    setRunning(action);
    setRefusal(null);
    try {
      await request();
      setConfirming(false);
      setChoosing(false);
    } catch (caught) {
      setRefusal(caught);
    } finally {
      setRunning(null);
    }
  };
  const publish = (assigneeId: string | null) =>
    run('publish', async () => void (await actions.publish(assigneeId)));
  // Alone in the family there is nobody to choose.
  const alone = family.members.length === 1;
  const askForBuyer = openModalFromTrigger(() => {
    setRefusal(null);
    setChoosing(true);
  });
  const complete = () => run('complete', async () => void (await actions.complete()));
  const again = () =>
    run('again', async () => {
      const { id } = await actions.again();
      router.push(`${FAMILY_LISTS_PATH}/${id}`);
    });

  const draft = list.state === 'draft';
  const completed = list.state === 'completed';
  const addHref = `/categories?familyListId=${encodeURIComponent(listId)}`;
  const here = `${family.membership}/${listId}`;
  const openImport = openModalFromTrigger(() => setImporting(here));
  // Second in both states below, so that its report survives the refresh its own import causes.
  const importWindow = importing === here && (
    <FamilyImport
      key={here}
      membership={family.membership}
      list={list}
      family={family.name}
      onClose={() => setImporting((open) => (open === here ? null : open))}
    />
  );
  if (list.items.length === 0 && !completed) {
    return (
      <>
        <ShoppingListEmptyState
          listName={list.name}
          onImport={() => setImporting(here)}
          listsHref={FAMILY_LISTS_PATH}
          addHref={addHref}
          subtitle={draft ? t('list.emptySubtitle') : undefined}
        />
        {importWindow}
      </>
    );
  }

  const refusalText = refusal ? <SheetError>{errorText(refusal)}</SheetError> : null;
  return (
    <>
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 -mx-4 sm:mx-0 px-3 py-2 sm:p-5 pb-24 rounded-2xl">
        <div className="max-w-2xl mx-auto">
          <div className="mb-3 hidden sm:flex items-center justify-between gap-4">
            <Link
              href={FAMILY_LISTS_PATH}
              className="inline-flex items-center gap-2 text-blue-600 hover:text-blue-800 font-medium"
            >
              <span>←</span>
              <span>{tPage('backToLists')}</span>
            </Link>
          </div>

          <div className="mb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h1 className="flex min-w-0 flex-1 basis-32 items-center gap-2 text-xl sm:text-3xl font-bold text-gray-900">
                <ShoppingCart className="size-6 sm:size-8 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">{list.name}</span>
              </h1>
              <p className="shrink-0 rounded-full bg-blue-100 px-2.5 py-1 text-xs font-medium text-gray-700">
                {draft
                  ? t('lists.draft')
                  : t('lists.progress', { bought: list.boughtCount, total: list.itemCount })}
              </p>
            </div>
            <p className="mb-2 mt-1 text-xs text-gray-600 wrap-anywhere">
              {draft ? t('list.draftHint') : t('list.author', { name: actorName(list.author) })}
            </p>
            {list.assignee && (
              <p className="mb-2 text-xs text-gray-600 wrap-anywhere">{buyerText(list.assignee)}</p>
            )}
            {!completed && (
              // On a narrow screen the search keeps its whole width and the button goes below it.
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1 basis-64">
                  <FamilyProductSearch listId={listId} membership={family.membership} />
                </div>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={openImport}
                  className="flex min-h-11 min-w-28 grow items-center justify-center gap-1 rounded-xl bg-gradient-to-r from-green-500 to-teal-600 px-2 py-1 text-xs font-semibold text-white transition-all hover:from-green-600 hover:to-teal-700 sm:grow-0 sm:px-4 sm:text-sm"
                >
                  <ClipboardList className="size-4 shrink-0" aria-hidden="true" />
                  <span>{tPage('importFromText')}</span>
                </button>
              </div>
            )}
          </div>

          <ShoppingSections
            listId={listId}
            items={items}
            presentation={presentation}
            focus={focus}
            onToggle={actions.togglePurchased}
            onRemove={actions.removeItem}
            onUpdateNote={actions.updateNote}
            isItemBusy={actions.isItemBusy}
            isPurchaseDisabled={actions.isItemBusy}
            readOnly={completed}
          />

          {completed && (
            <div className="mb-4 space-y-1 rounded-2xl bg-white/60 p-4">
              <p className="font-semibold text-gray-900">{t('list.readOnly')}</p>
              <Buyers list={list} />
              {list.completedBy && (
                <p className="text-gray-700 wrap-anywhere">
                  {t('list.completedBy', { name: actorName(list.completedBy) })}
                </p>
              )}
            </div>
          )}

          <div className="mb-6 space-y-2">
            {!confirming && !choosing && refusalText}
            {draft && (
              <button
                type="button"
                aria-haspopup={alone ? undefined : 'dialog'}
                onClick={alone ? () => void publish(null) : askForBuyer}
                disabled={running !== null}
                className={MAIN_BUTTON}
              >
                {t(running === 'publish' ? 'list.publishing' : 'list.publish')}
              </button>
            )}
            {list.state === 'published' && (
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={openModalFromTrigger(() => {
                  setRefusal(null);
                  setConfirming(true);
                })}
                className={MAIN_BUTTON}
              >
                {t('list.complete')}
              </button>
            )}
            {completed && (
              <>
                <button
                  type="button"
                  onClick={() => void again()}
                  disabled={running !== null}
                  className={MAIN_BUTTON}
                >
                  {t('list.again')}
                </button>
                <p className="text-center text-sm text-gray-600">{t('list.againHint')}</p>
              </>
            )}
          </div>

          {!completed && (
            <Link
              href={addHref}
              className="block bg-blue-600 hover:bg-blue-700 text-white px-2 py-3 rounded-xl text-sm font-semibold text-center transition-colors"
            >
              {tPage('addProducts')}
            </Link>
          )}
        </div>

        {/* The author may have published it in another tab: then there is nothing to choose. */}
        {choosing && draft && (
          <PublishSheet
            members={family.members}
            publishing={running !== null}
            error={refusalText}
            onChoose={() => setRefusal(null)}
            onPublish={(assigneeId) => void publish(assigneeId)}
            onClose={() => setChoosing(false)}
          />
        )}

        {/* Somebody else may complete the list while the question is open: then there is none. */}
        {confirming && list.state === 'published' && (
          <AccountSheet
            title={t('list.completeTitle')}
            onClose={() => setConfirming(false)}
            busy={running !== null}
          >
            <div className="space-y-3.5">
              <Buyers list={list} />
              <p className="text-muted-foreground">{t('list.completeHint')}</p>
              {refusalText}
              <div className="space-y-2.5">
                <SheetButton onClick={() => void complete()} disabled={running !== null}>
                  {t(running === 'complete' ? 'list.completing' : 'list.complete')}
                </SheetButton>
                <SheetButton
                  tone="light"
                  onClick={() => setConfirming(false)}
                  disabled={running !== null}
                >
                  {tCommon('cancel')}
                </SheetButton>
              </div>
            </div>
          </AccountSheet>
        )}
      </div>
      {importWindow}
    </>
  );
}
