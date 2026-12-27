'use client';

import { Sparkles, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useLocale, useTranslations } from 'next-intl';
import { useAddCardToList } from '@/hooks/useAddCardToList';
import { useCardSearch } from '@/hooks/useCardSearch';
import { useCatalogCategories } from '@/hooks/useCatalogCategories';
import { useActiveList } from '@/hooks/useListsQuery';
import { localizedName } from '@/lib/catalog-name';
import { cn } from '@/lib/utils';
import type { NamedCard, ProductCard } from '@/lib/product-card';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { cardName } from '@/lib/product-card';
import type { ProductDraft } from '@/lib/product-choice';
import {
  draftFormKey,
  ServerMessageError,
  smartCreate,
  type CreateChoice,
  type CreatedProduct,
} from '@/lib/smart-create';
import { usePersonalPicture } from '@/store/personalPicture';
import { PendingEmojiActions } from './PendingEmojiActions';
import { PersonalPictureEntry, PersonalPicturePanel } from './PersonalPicture';
import { ProductCardList } from './ProductCardList';
import { ProductCreateDraftForm } from './ProductCreateDraftForm';
import VariantParentPicker from './VariantParentPicker';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';

interface AddProductModalProps {
  categoryId: string;
  categoryName: string;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (product: CreatedProduct) => void;
  /** Given where this person may make own variants: the window then offers both kinds. */
  onPickParent?: (parent: ProductCard) => void;
}

const primaryButton =
  'flex flex-1 items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-3 font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';

export default function AddProductModal({
  categoryId,
  categoryName,
  isOpen,
  onClose,
  onSuccess,
  onPickParent,
}: AddProductModalProps) {
  const [kind, setKind] = useState<'product' | 'variant'>('product');
  // The screens of the person's own picture (AGE-2098) take the place of the form in this window.
  const [picture, setPicture] = useState(false);
  // Whether this window shows anything of them, the way into them included. Without it the window
  // is laid out as it always was.
  const pictureOffered = usePersonalPicture(
    (state) =>
      !!(
        state.press ||
        (state.infoFailed && state.offered) ||
        state.info?.enabled ||
        state.info?.draft
      )
  );
  const savingPicture = usePersonalPicture((state) => state.saving);
  const [productName, setProductName] = useState('');
  const [busy, setBusy] = useState<'draft' | 'create' | 'add' | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [addedToList, setAddedToList] = useState<string | null>(null);
  // The server's answer to a press; it replaces the hints until the name changes.
  const [answer, setAnswer] = useState<CreateChoice | null>(null);
  const [emojiTarget, setEmojiTarget] = useState<{
    offer: PendingEmojiOffer;
    id: string;
    name: string;
  } | null>(null);
  const pending = useRef(false);
  const draftRequestId = useRef(0);
  const router = useRouter();
  const { data: session } = useSession();
  const { activeListId } = useActiveList();
  const addCard = useAddCardToList();
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const name = productName.trim();
  const search = useCardSearch(isOpen ? productName : '');
  const choice = answer?.name === name ? answer : null;
  const cards = choice?.cards ?? search.cards;
  const hasExact = choice
    ? choice.cards.length > 0 && !choice.canReject
    : cards.some(({ match }) => match === 'exact');
  const hasDraftForm = Boolean(choice?.draft && !hasExact);
  const categoriesQuery = useCatalogCategories({ enabled: isOpen && hasDraftForm });

  // A draft outlives the switch (FR-19), so it is asked for each time the window opens by an account.
  const account = !!session?.user && !session.user.isGuest;
  useEffect(() => {
    if (isOpen && account) void usePersonalPicture.getState().load();
  }, [isOpen, account]);

  if (!isOpen) return null;

  // Nobody may create before the search has answered for this very name.
  const canCreate = !!choice || search.status === 'ready';

  const run = async (kind: 'draft' | 'create' | 'add', action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(kind);
    setError('');
    setStatus('');
    setAddedToList(null);
    setEmojiTarget(null);
    try {
      await action();
    } finally {
      pending.current = false;
      setBusy(null);
    }
  };

  const refreshCatalog = (product: CreatedProduct) => {
    // The catalog write has completed. Consumer/cache/navigation housekeeping cannot
    // relabel it as a failed create and encourage a second create request.
    try {
      void Promise.resolve(onSuccess?.(product)).catch((error: unknown) => {
        console.error('Error refreshing created product:', error);
      });
    } catch (error) {
      console.error('Error refreshing created product:', error);
    }
    try {
      router.refresh();
    } catch (error) {
      console.error('Error refreshing catalog:', error);
    }
  };

  const runSmartCreate = async ({
    targetName,
    shown,
    draft,
    targetCategoryId,
  }: {
    targetName: string;
    shown: ProductCard[];
    draft?: ProductDraft;
    targetCategoryId: string;
  }) => {
    const result = await smartCreate({
      name: targetName,
      shown,
      draft,
      categoryId: targetCategoryId,
    });
    if (result.kind === 'choice') {
      setAnswer(result.choice);
      return;
    }
    if (result.kind === 'exists') {
      setAnswer({ name: targetName, message: '', cards: [result.card], canReject: false });
      return;
    }
    const createdName = localizedName(result.product, locale);
    if (result.emojiOffer) {
      setEmojiTarget({ offer: result.emojiOffer, id: result.product.id, name: createdName });
    }
    // The model's own `reasoning` is free English text whatever the interface language, so it
    // stays a diagnostic field of the response and is not shown to the shopper.
    setStatus(t('addProduct.created', { name: createdName }));
    setProductName('');
    setAnswer(null);
    refreshCatalog(result.product);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name || !canCreate || hasExact || hasDraftForm) return;
    void run('draft', async () => {
      try {
        await runSmartCreate({ targetName: name, shown: cards, targetCategoryId: categoryId });
      } catch (error) {
        setError(
          error instanceof ServerMessageError ? error.message : t('addProduct.createFailed')
        );
      }
    });
  };

  const handleConfirmDraft = (confirmedDraft: ProductDraft) => {
    if (!choice) return;
    void run('create', async () => {
      try {
        await runSmartCreate({
          targetName: choice.name,
          shown: cards,
          draft: confirmedDraft,
          targetCategoryId: categoryId,
        });
      } catch (error) {
        setError(
          error instanceof ServerMessageError ? error.message : t('addProduct.createFailed')
        );
      }
    });
  };

  const handleRequestDraft = (newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const requestId = ++draftRequestId.current;
    void run('draft', async () => {
      try {
        const result = await smartCreate({ name: trimmed, shown: [], categoryId });
        if (requestId !== draftRequestId.current) return;
        setProductName(trimmed);
        if (result.kind === 'choice') {
          setAnswer(result.choice);
          return;
        }
        if (result.kind === 'exists') {
          setAnswer({ name: trimmed, message: '', cards: [result.card], canReject: false });
        }
      } catch (error) {
        if (requestId !== draftRequestId.current) return;
        setError(
          error instanceof ServerMessageError ? error.message : t('addProduct.createFailed')
        );
      }
    });
  };

  const handleCancelDraft = () => {
    if (pending.current) return;
    draftRequestId.current += 1;
    setAnswer(null);
    setError('');
  };

  const handlePick = (card: NamedCard) => {
    if (!session?.user) {
      router.push('/login');
      return;
    }
    if (!activeListId) {
      setError(t('shared.selectListFirst'));
      return;
    }
    void run('add', async () => {
      try {
        await addCard.mutateAsync({ listId: activeListId, card });
        setStatus(t('addProduct.added', { name: cardName(card, locale) }));
        setAddedToList(activeListId);
        setProductName('');
        setAnswer(null);
      } catch (error) {
        console.error('Error adding a card:', error);
        setError(t('shared.addProductFailed'));
      }
    });
  };

  const handleClose = () => {
    draftRequestId.current += 1;
    setProductName('');
    setError('');
    setStatus('');
    setAddedToList(null);
    setAnswer(null);
    setEmojiTarget(null);
    setKind('product');
    setPicture(false);
    usePersonalPicture.getState().dismissSaved();
    onClose();
  };

  const handlePickParent = (parent: ProductCard) => {
    flushSync(handleClose);
    onPickParent?.(parent);
  };

  const openPicture = () => {
    const { form, press, info, setName } = usePersonalPicture.getState();
    // What is typed here already is the name of the picture too.
    if (name && !form.name && !press && !info?.draft) setName(name);
    setError('');
    setStatus('');
    setAddedToList(null);
    setPicture(true);
  };

  const closePicture = () => {
    flushSync(() => {
      setPicture(false);
      setError('');
      setStatus('');
      setAddedToList(null);
    });
    usePersonalPicture.getState().dismissSaved();
    document.querySelector<HTMLElement>('[data-personal-entry]')?.focus();
  };

  return (
    <Modal
      label={t('addProduct.title')}
      onClose={handleClose}
      closeDisabled={!!busy || savingPicture}
      className={cn(
        'max-w-md',
        (onPickParent || picture || pictureOffered) && 'modal-panel-large-text'
      )}
    >
      <div className="modal-header @container flex justify-between items-center px-[24px]">
        <h2 className="text-2xl @max-[15rem]:text-base font-bold text-gray-900">
          {t('addProduct.title')}
        </h2>
        <button
          onClick={handleClose}
          disabled={!!busy || savingPicture}
          aria-label={tCommon('close')}
          // The area of a finger; the margins give back the room, so the sign and the header stay.
          className="-my-1.5 -mr-[15px] flex h-11 w-11 @max-[15rem]:w-[44px] shrink-0 items-center justify-center text-gray-400 hover:text-gray-600 text-2xl leading-none"
        >
          ×
        </button>
      </div>

      {onPickParent && !picture && (
        <div className="modal-body min-h-0! shrink-0 pt-0">
          <div
            role="group"
            aria-label={t('ownVariants.kindLabel')}
            className="flex flex-wrap rounded-xl border border-slate-200/80 bg-white/90 p-1 shadow-sm"
          >
            {(['product', 'variant'] as const).map((one) => (
              <button
                key={one}
                type="button"
                aria-pressed={kind === one}
                disabled={!!busy}
                onClick={() => setKind(one)}
                className={cn(
                  'flex min-h-11 flex-[1_1_8.5rem] items-center justify-center rounded-lg px-2 py-[2px] text-center font-semibold leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  kind === one ? 'bg-primary/10 text-primary' : 'text-slate-600 hover:bg-slate-50'
                )}
              >
                {t(one === 'product' ? 'ownVariants.kindProduct' : 'ownVariants.kindVariant')}
              </button>
            ))}
          </div>
        </div>
      )}

      {kind === 'variant' && (
        <VariantParentPicker onPick={handlePickParent} onCancel={handleClose} />
      )}

      {picture && (
        <PersonalPicturePanel
          categoryId={categoryId}
          onBack={closePicture}
          onDone={handleClose}
          onSaved={refreshCatalog}
          onPick={handlePick}
          adding={busy === 'add'}
          addStatus={status}
          addError={error}
          addedToList={addedToList}
        />
      )}

      <form
        onSubmit={handleSubmit}
        hidden={kind === 'variant' || picture}
        className={cn('modal-form', picture && 'hidden!')}
      >
        <ModalBody>
          <p className="text-gray-600 mb-4">
            {t.rich('addProduct.category', {
              category: categoryName,
              name: (chunks) => <span className="font-semibold">{chunks}</span>,
            })}
          </p>

          {!picture && <PersonalPictureEntry onOpen={openPicture} />}

          <div className="mb-4">
            <label htmlFor="productName" className="block text-sm font-medium text-gray-700 mb-2">
              {t('addProduct.nameLabel')}
            </label>
            <input
              type="text"
              id="productName"
              value={productName}
              onChange={(e) => {
                draftRequestId.current += 1;
                setProductName(e.target.value);
                setError('');
              }}
              placeholder={t('addProduct.namePlaceholder')}
              className="w-full px-4 py-3 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900"
              autoFocus
              disabled={!!busy}
            />
            {error && (
              <p role="alert" className="text-red-500 text-sm mt-2">
                {error}
              </p>
            )}
            {status && (
              <p
                role="status"
                className="bg-green-50 border border-green-200 rounded-lg p-4 text-green-800 text-sm mt-2"
              >
                {status}
                {addedToList && (
                  <Link href={`/lists/${addedToList}`} className="ml-2 underline">
                    {t('search.openList')}
                  </Link>
                )}
              </p>
            )}
          </div>

          {name && (
            <div className="mb-4 space-y-3 text-sm text-gray-700">
              {!choice && search.status === 'searching' && <p>{t('shared.searchChecking')}</p>}
              {!choice && search.status === 'failed' && (
                <p role="alert" className="text-red-600">
                  {t('shared.searchFailed')}
                </p>
              )}
              {hasExact ? (
                <p role="status">{t('shared.exactExists')}</p>
              ) : choice ? (
                <p role="status">{choice.message}</p>
              ) : (
                cards.length > 0 && <p>{t('shared.existingCards')}</p>
              )}
              <ProductCardList
                cards={cards}
                label={t('shared.existingCards')}
                disabled={!!busy}
                onPick={handlePick}
              />
              {hasDraftForm && choice?.draft && (
                <ProductCreateDraftForm
                  key={draftFormKey(choice.name, choice.draft)}
                  initialName={choice.name}
                  draft={choice.draft}
                  categories={categoriesQuery.data ?? []}
                  categoriesLoading={categoriesQuery.isLoading}
                  fallbackCategoryName={
                    choice.draft.categoryId === categoryId ? categoryName : undefined
                  }
                  showNameInput={false}
                  confirmLabel={choice.cards.length > 0 ? t('shared.notThisProduct') : undefined}
                  busy={!!busy}
                  onConfirm={handleConfirmDraft}
                  onRequestDraft={handleRequestDraft}
                  onCancel={handleCancelDraft}
                />
              )}
            </div>
          )}

          {emojiTarget && (
            <PendingEmojiActions
              key={emojiTarget.id}
              offer={emojiTarget.offer}
              productId={emojiTarget.id}
              name={emojiTarget.name}
              onSaved={() => router.refresh()}
            />
          )}

          <div className="bg-gradient-to-r from-purple-50 to-indigo-50 rounded-lg p-4 mb-4">
            <p className="text-sm font-semibold text-gray-800 mb-2 flex items-center gap-2">
              <Sparkles className="size-4 shrink-0" aria-hidden="true" />
              <span>{t('addProduct.smartTitle')}</span>
            </p>
            <ul className="text-xs text-gray-600 space-y-1 ml-6">
              <li>• {t('addProduct.smartCategory')}</li>
              <li>• {t('addProduct.smartEmoji')}</li>
            </ul>
          </div>
        </ModalBody>
        <ModalFooter className="flex flex-col-reverse gap-3 sm:flex-row">
          <button
            type="button"
            onClick={handleClose}
            disabled={!!busy}
            className="flex-1 px-4 py-3 border-2 border-gray-300 text-gray-700 rounded-lg font-semibold hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            {tCommon('cancel')}
          </button>
          {name && !choice && search.status === 'failed' ? (
            <button type="button" onClick={search.retry} className={primaryButton}>
              {t('shared.searchRetry')}
            </button>
          ) : (
            !hasExact &&
            !hasDraftForm && (
              <button type="submit" disabled={!!busy || !canCreate} className={primaryButton}>
                {(busy === 'draft' || busy === 'create') && (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                )}
                <span>
                  {busy === 'draft'
                    ? t('addProduct.creating')
                    : busy === 'create'
                      ? t('shared.creatingConfirmed')
                      : !canCreate
                        ? t('addProduct.create')
                        : cards.length > 0
                          ? t('shared.notThisProduct')
                          : t('shared.noSimilarCreate')}
                </span>
              </button>
            )
          )}
        </ModalFooter>
      </form>
    </Modal>
  );
}
