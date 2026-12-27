'use client';

import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { useLocale, useTranslations } from 'next-intl';
import { useAddCardToList } from '@/hooks/useAddCardToList';
import { useCardSearch } from '@/hooks/useCardSearch';
import { useActiveList } from '@/hooks/useListsQuery';
import {
  useOwnVariantWrites,
  VariantGoneError,
  type ProductVariant,
} from '@/hooks/useOwnVariantWrites';
import type { Product } from '@/hooks/useProductSelection';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { cardName, type NamedCard, type ProductCard } from '@/lib/product-card';
import { productImageUrl } from '@/lib/product-image';
import { ServerMessageError } from '@/lib/smart-create';
import { LocalizedName } from '@/components/ui/LocalizedName';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { ProductImage } from '@/components/ui/ProductImage';
import { ProductCardList } from './ProductCardList';

/** `isGlobal` is unknown for a product that the search has found. */
export type VariantParent = Omit<Product, 'variants' | 'category'>;

const primaryButton =
  'flex flex-1 items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-3 font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';
const secondaryButton =
  'flex-1 rounded-lg border-2 border-gray-300 px-4 py-3 font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-50';

/** The one form of an own variant: makes one under `parent`, or renames `variant`. */
export default function OwnVariantForm({
  parent,
  variant,
  onGone,
  onClose,
}: {
  parent: VariantParent;
  variant?: ProductVariant;
  /** The server knows no such product or variant, or the switch is off now. */
  onGone: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const { data: session } = useSession();
  const { activeListId } = useActiveList();
  const addCard = useAddCardToList();
  const { save } = useOwnVariantWrites();
  const initialName = variant ? localizedName(variant, locale) : '';
  const [typed, setTyped] = useState(initialName);
  const [busy, setBusy] = useState<'save' | 'add' | null>(null);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<{ name: string; listId: string } | null>(null);
  const [saved, setSaved] = useState<ProductVariant | null>(null);
  // The server's answer to a press; it replaces the hints until the name changes.
  const [answer, setAnswer] = useState<{
    name: string;
    cards: ProductCard[];
    canReject: boolean;
  } | null>(null);
  const pending = useRef(false);
  const footer = useRef<HTMLDivElement>(null);

  const name = typed.trim();
  const changed = name !== '' && name !== initialName;
  const search = useCardSearch(changed && !saved ? name : '');
  const choice = answer?.name === name ? answer : null;
  const ofAdmin = !variant && session?.user?.role === 'ADMIN' && parent.isGlobal !== false;
  // As the server leaves them out: the variant that is renamed, and the parent, which is no hint.
  const hints = search.cards.filter(({ id, match, matchedVariant }) =>
    matchedVariant ? matchedVariant.id !== variant?.id : id !== parent.id || match === 'exact'
  );
  const cards = choice?.cards ?? hints;
  // For a shared variant the server does not look at private names, so only it can tell.
  const taken = choice
    ? !choice.canReject
    : !ofAdmin &&
      hints.some(
        ({ id, match, matchedVariant }) =>
          match === 'exact' && (!matchedVariant || id === parent.id)
      );
  // Nobody may save before the search has answered for this very name.
  const canSave = changed && !taken && (choice !== null || search.status === 'ready');
  const searchFailed = !choice && search.status === 'failed';

  // A button that was pressed may be closed or gone after the answer; the focus stays in the window.
  useEffect(() => {
    const dialog = footer.current?.closest('[role="dialog"]');
    if (busy || !dialog || dialog.contains(document.activeElement)) return;
    footer.current?.querySelector<HTMLElement>('button:last-of-type')?.focus();
  }, [busy]);

  const run = async (kind: 'save' | 'add', action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(kind);
    setError('');
    setAdded(null);
    try {
      await action();
    } finally {
      pending.current = false;
      setBusy(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    void run('save', async () => {
      try {
        const result = await save({ productId: parent.id, variantId: variant?.id }, name, cards);
        if (result.kind === 'saved') setSaved(result.variant);
        else setAnswer({ name, cards: result.cards, canReject: result.canReject });
      } catch (caught) {
        if (caught instanceof VariantGoneError) {
          setError(t('ownVariants.gone'));
          onGone();
        } else {
          setError(
            caught instanceof ServerMessageError ? caught.message : t('ownVariants.noAnswer')
          );
        }
      }
    });
  };

  const addToList = (card: NamedCard) => {
    if (!activeListId) {
      setError(t('shared.selectListFirst'));
      return;
    }
    void run('add', async () => {
      try {
        await addCard.mutateAsync({ listId: activeListId, card });
        setAdded({ name: cardName(card, locale), listId: activeListId });
      } catch (caught) {
        console.error('Error adding a card:', caught);
        setError(t('shared.addProductFailed'));
      }
    });
  };

  const title = t(variant ? 'ownVariants.renameTitle' : 'ownVariants.addVariant');
  const parentName = localizedName(parent, locale);
  const savedName = saved && localizedName(saved, locale);

  return (
    <Modal
      label={title}
      onClose={onClose}
      closeDisabled={!!busy}
      className="modal-panel-large-text @container max-w-md"
    >
      <div className="modal-header @container">
        <h2 className="text-2xl @max-[15rem]:text-base @min-[15rem]:hyphens-none font-bold text-gray-900">
          {title}
        </h2>
      </div>
      <form onSubmit={handleSubmit} className="modal-form">
        <ModalBody className="@max-[18rem]:min-h-[160px]">
          {/* With large text the name goes under the picture, to have room for its words. */}
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <ProductImage
              src={productImageUrl(parent, locale)}
              alt=""
              size={48}
              className="size-[48px] shrink-0"
            />
            <LocalizedName
              names={namesOf(parent)}
              locale={locale}
              className="grow basis-32"
              primaryClassName="block font-medium text-gray-900"
            />
          </div>

          {saved ? (
            <p
              role="status"
              className="rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-800"
            >
              {variant
                ? t('ownVariants.renamed', { name: savedName! })
                : t('ownVariants.created', { name: savedName!, product: parentName })}
            </p>
          ) : (
            <>
              <label
                htmlFor="ownVariantName"
                className="mb-2 block text-sm font-medium text-gray-700"
              >
                {t('ownVariants.nameLabel')}
              </label>
              <input
                type="text"
                id="ownVariantName"
                value={typed}
                onChange={(event) => {
                  setTyped(event.target.value);
                  setError('');
                }}
                placeholder={t('ownVariants.namePlaceholder')}
                aria-describedby="ownVariantAudience"
                autoComplete="off"
                // Not `disabled`: the field keeps the focus while the name is saved.
                readOnly={!!busy}
                autoFocus
                className="w-full rounded-lg border-2 border-gray-300 px-4 py-3 text-gray-900 focus:border-blue-500 focus:outline-none"
              />
              <p id="ownVariantAudience" className="mt-2 text-sm text-gray-600">
                {t(
                  !ofAdmin
                    ? 'ownVariants.onlyYou'
                    : parent.isGlobal
                      ? 'ownVariants.forEveryone'
                      : 'ownVariants.forEveryoneIfShared'
                )}
              </p>
            </>
          )}

          {error && (
            <p role="alert" className="mt-3 text-sm text-red-600">
              {error}
            </p>
          )}
          {added && (
            <p
              role="status"
              className="mt-3 rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-800"
            >
              {t('ownVariants.added', { name: added.name })}
              <Link
                href={`/lists/${added.listId}`}
                className="flex min-h-[44px] w-fit items-center underline"
              >
                {t('search.openList')}
              </Link>
            </p>
          )}

          {!saved && changed && (
            <div className="mt-4 space-y-3 text-sm text-gray-700">
              {!choice && search.status === 'searching' && <p>{t('shared.searchChecking')}</p>}
              {searchFailed && (
                <p role="alert" className="text-red-600">
                  {t('shared.searchFailed')}
                </p>
              )}
              {cards.length > 0 && (
                <p role="status">
                  {t(
                    taken
                      ? 'ownVariants.taken'
                      : choice
                        ? 'ownVariants.similarAgain'
                        : 'ownVariants.similar'
                  )}
                </p>
              )}
              <ProductCardList
                cards={cards}
                label={t('ownVariants.similar')}
                disabled={!!busy}
                onPick={addToList}
                // Safari puts the hyphen of a broken word outside a narrow line.
                className="hyphens-manual"
              />
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <div
            ref={footer}
            className="flex flex-col-reverse gap-3 sm:flex-row @max-[18rem]:[&>button]:p-2"
          >
            <button type="button" onClick={onClose} disabled={!!busy} className={secondaryButton}>
              {saved ? t('ownVariants.done') : tCommon('cancel')}
            </button>
            {saved ? (
              !variant &&
              !added && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => addToList({ ...parent, matchedVariant: saved })}
                  className={primaryButton}
                >
                  {t('ownVariants.addToList')}
                </button>
              )
            ) : searchFailed ? (
              <button type="button" onClick={search.retry} className={primaryButton}>
                {t('shared.searchRetry')}
              </button>
            ) : (
              !taken && (
                <button type="submit" disabled={!!busy || !canSave} className={primaryButton}>
                  {busy === 'save' && (
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  )}
                  <span>
                    {t(
                      busy === 'save'
                        ? 'ownVariants.saving'
                        : canSave && cards.length > 0
                          ? 'ownVariants.notThis'
                          : variant
                            ? 'ownVariants.save'
                            : 'ownVariants.create'
                    )}
                  </span>
                </button>
              )
            )}
          </div>
        </ModalFooter>
      </form>
    </Modal>
  );
}
