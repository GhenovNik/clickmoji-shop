'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2, Search, Sparkles } from 'lucide-react';
import { PendingEmojiActions } from '@/components/products/PendingEmojiActions';
import { ProductCardList } from '@/components/products/ProductCardList';
import { ProductCreateDraftForm } from '@/components/products/ProductCreateDraftForm';
import { ProductSearchRows } from '@/components/products/ProductSearchRows';
import { familyRequest, FamilyRequestError } from '@/hooks/family/family-request';
import { familyRetry, useFamilyErrorText, useFamilyRefusal } from '@/hooks/family/useFamily';
import { useAddFamilyItems } from '@/hooks/family/useFamilyList';
import { useFamilyProducts } from '@/hooks/family/useFamilyProducts';
import { useCatalogCategories } from '@/hooks/useCatalogCategories';
import { localizedName } from '@/lib/catalog-name';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { cardName, type ProductCard } from '@/lib/product-card';
import { familyKeys } from '@/lib/query-keys';
import {
  draftFormKey,
  ServerMessageError,
  type CreateChoice,
  type CreatePress,
} from '@/lib/smart-create';
import DeleteFamilyProductDialog from './DeleteFamilyProductDialog';

/** A product made here. It is in the family catalogue already, whatever happens to the list. */
type Created = { id: string; name: string; offer: PendingEmojiOffer | null; added: boolean };

type Target = { listId: string; membership: string | null };

/**
 * The search of a family list: the shared catalogue and the products of the family. What is in
 * neither is created here, by the same steps as a personal product, and belongs to the family.
 *
 * Everything typed, proposed and awaited belongs to one list and one membership: another one starts
 * with an empty search. A membership that only became known is not another one.
 */
export default function FamilyProductSearch({ listId, membership }: Target) {
  const [owner, setOwner] = useState({ listId, membership, turn: 0 });
  if (owner.listId !== listId || owner.membership !== membership) {
    const same = owner.listId === listId && owner.membership === null;
    setOwner({ listId, membership, turn: owner.turn + (same ? 0 : 1) });
  }
  return <TargetSearch key={owner.turn} listId={listId} membership={membership} />;
}

function TargetSearch({ listId, membership }: Target) {
  const t = useTranslations('family');
  const tCatalog = useTranslations('catalog');
  const locale = useLocale();
  const router = useRouter();
  const pathname = usePathname();
  const listPath = `${FAMILY_LISTS_PATH}/${listId}`;
  const addItems = useAddFamilyItems(membership, listId);
  const products = useFamilyProducts(membership, listId);
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  const [typed, setTyped] = useState('');
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string | null>>({});
  // What the server asks for instead of creating; it belongs to the typed name.
  const [choice, setChoice] = useState<CreateChoice | null>(null);
  const [creating, setCreating] = useState<'draft' | 'product' | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [deleting, setDeleting] = useState<ProductCard | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const working = useRef(false);
  // An answer for a name that was typed over, or for a screen that is gone, changes nothing.
  const version = useRef(0);
  useEffect(() => () => void (version.current += 1), []);
  // An addition goes on after a change of the text, but the page of a former target opens nothing.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);

  const hasDraftForm = Boolean(choice?.draft && (choice.canReject || choice.cards.length === 0));
  const categories = useCatalogCategories({ enabled: hasDraftForm });

  useEffect(() => {
    const timer = setTimeout(() => setTerm(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  const asking = deleting !== null;
  useEffect(() => {
    // The question stands outside of the box and above it: a press in it closes nothing here.
    if (asking) return;
    const onPress = (event: MouseEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPress);
    return () => document.removeEventListener('mousedown', onPress);
  }, [asking]);

  const query = useQuery({
    queryKey: familyKeys.search(membership ?? '', term, locale),
    queryFn: ({ signal }) =>
      familyRequest<{ products: ProductCard[] }>(
        `/search?q=${encodeURIComponent(term)}&locale=${encodeURIComponent(locale)}`,
        { membership, signal }
      ).then(({ products }) => products),
    enabled: membership !== null && term.length > 0,
    retry: familyRetry,
  });
  useEffect(() => refuse(query.error), [query.error, refuse]);

  const show = (text: string) => {
    setTyped(text);
    setTerm(text);
  };
  const clear = () => {
    show('');
    setChoice(null);
    setOpen(false);
    setSelectedVariants({});
  };

  const add = async (product: ProductCard) => {
    if (working.current) return;
    working.current = true;
    setAdding(true);
    setError(null);
    try {
      const variantId = product.matchedVariant?.id ?? selectedVariants[product.id] ?? null;
      await addItems([{ productId: product.id, variantId }]);
      if (gone.current) return;
      clear();
      router.push(listPath);
    } catch (caught) {
      setError(caught);
    } finally {
      working.current = false;
      setAdding(false);
    }
  };

  // The product exists, so a failure here is only about the list, and only that is repeated.
  const addCreated = async (product: Created) => {
    setAdding(true);
    setError(null);
    try {
      await addItems([{ productId: product.id, variantId: null }]);
      if (gone.current) return;
      setCreated({ ...product, added: true });
      clear();
      if (!product.offer) router.push(listPath);
    } catch (caught) {
      setError(caught);
    } finally {
      setAdding(false);
    }
  };
  const retryAdd = async () => {
    if (working.current || !created) return;
    working.current = true;
    await addCreated(created);
    working.current = false;
  };

  const create = async (press: CreatePress) => {
    if (working.current || !press.name) return;
    working.current = true;
    const started = version.current;
    setError(null);
    setCreated(null);
    setCreating(press.draft ? 'product' : 'draft');
    try {
      const result = await products.create(press);
      if (started !== version.current) return;
      if (result.kind === 'choice') {
        show(press.name);
        setChoice(result.choice);
      } else if (result.kind === 'exists') {
        show(press.name);
        setChoice({ name: press.name, message: '', cards: [result.card], canReject: false });
      } else {
        const product = {
          id: result.product.id,
          name: localizedName(result.product, locale),
          offer: result.emojiOffer ?? null,
          added: false,
        };
        setCreated(product);
        setChoice(null);
        setOpen(false);
        await addCreated(product);
      }
    } catch (caught) {
      if (started === version.current) setError(caught);
    } finally {
      working.current = false;
      setCreating(null);
    }
  };

  const closeQuestion = (deleted: boolean) => {
    if (deleted && created?.id === deleting?.id) setCreated(null);
    setDeleting(null);
  };
  // The button that opened the question may be gone with its row.
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking && document.activeElement === document.body) {
      inputRef.current?.focus({ preventScroll: true });
    }
    wasAsking.current = asking;
  }, [asking]);

  const errorMessage = (caught: unknown) => {
    if (caught instanceof ServerMessageError) return caught.message;
    return caught instanceof FamilyRequestError
      ? errorText(caught)
      : tCatalog('search.createFailed');
  };

  const found = query.data ?? [];
  const searching = typed.trim() !== term || query.isPending;
  const busy = adding || creating !== null;
  const notAdded = created !== null && !created.added && !busy;
  // `shown` are the cards the press rejects.
  const createButton = (shown: ProductCard[]) => (
    <button
      type="button"
      onClick={() => void create({ name: typed.trim(), shown })}
      disabled={busy}
      className="flex w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-3 font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {creating ? (
        <>
          <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
          {tCatalog(creating === 'product' ? 'shared.creatingConfirmed' : 'search.creating')}
        </>
      ) : (
        <>
          <Sparkles className="size-4 shrink-0" aria-hidden="true" />
          {tCatalog(shown.length > 0 ? 'shared.notThisProduct' : 'search.createWithAi')}
        </>
      )}
    </button>
  );
  return (
    <>
      <div
        ref={boxRef}
        className="relative mx-auto w-full max-w-md"
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
      >
        {created?.added && created.offer && (
          <div className="mb-3 space-y-2 text-left wrap-anywhere text-gray-900 [&_button]:min-h-11 [&_label]:min-h-11">
            <p className="font-semibold">{created.name}</p>
            <PendingEmojiActions
              key={created.id}
              offer={created.offer}
              productId={created.id}
              name={created.name}
              place={products.pictures}
              onSaved={products.pictureSaved}
            />
            {pathname !== listPath && (
              <Link
                href={listPath}
                className="inline-flex min-h-11 items-center text-blue-600 underline"
              >
                {tCatalog('search.openList')}
              </Link>
            )}
          </div>
        )}
        <div className="relative">
          <input
            ref={inputRef}
            type="text"
            value={typed}
            readOnly={creating === 'product'}
            onChange={(event) => {
              version.current += 1;
              setTyped(event.target.value);
              setError(null);
              setChoice(null);
              setCreated(null);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            placeholder={t('list.searchPlaceholder')}
            aria-label={t('list.searchPlaceholder')}
            className="min-h-11 w-full rounded-xl border-2 border-gray-300 bg-white px-4 py-2 pr-10 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
          />
          <Search
            className="absolute right-3 top-1/2 size-5 -translate-y-1/2 text-gray-400"
            aria-hidden="true"
          />
        </div>
        {error !== null && (
          <p role="alert" className="mt-2 text-sm wrap-anywhere text-red-600">
            {notAdded && `${t('product.createdButAddFailed')} `}
            {errorMessage(error)}
          </p>
        )}
        {notAdded && (
          <button
            type="button"
            onClick={() => void retryAdd()}
            className="min-h-11 text-sm text-blue-600 underline"
          >
            {tCatalog('search.retryListAdd')}
          </button>
        )}
        {open && typed.trim() && (
          <div className="absolute z-10 mt-2 max-h-96 w-full overflow-y-auto rounded-xl bg-white text-left shadow-lg">
            {choice ? (
              <div className="space-y-3 p-4 text-sm wrap-anywhere text-gray-700 [&_button]:min-h-11 [&_input]:min-h-11 [&_select]:min-h-11">
                <p role="status">
                  {choice.canReject || choice.cards.length === 0
                    ? choice.message
                    : tCatalog('shared.exactExists')}
                </p>
                <ProductCardList
                  cards={choice.cards}
                  label={tCatalog('shared.existingCards')}
                  disabled={busy}
                  onPick={(card) => void add(card)}
                />
                {hasDraftForm && choice.draft ? (
                  <ProductCreateDraftForm
                    key={draftFormKey(choice.name, choice.draft)}
                    initialName={choice.name}
                    draft={choice.draft}
                    categories={categories.data ?? []}
                    categoriesLoading={categories.isLoading}
                    catalogueNote={t('product.catalogue')}
                    confirmLabel={
                      choice.cards.length > 0 ? tCatalog('shared.notThisProduct') : undefined
                    }
                    busy={busy}
                    onConfirm={(draft) =>
                      void create({ name: choice.name, shown: choice.cards, draft })
                    }
                    onRequestDraft={(name) => void create({ name, shown: [] })}
                    onCancel={() => {
                      if (working.current) return;
                      setChoice(null);
                      setError(null);
                    }}
                  />
                ) : (
                  choice.canReject && createButton(choice.cards)
                )}
              </div>
            ) : found.length > 0 ? (
              <>
                <ProductSearchRows
                  products={found}
                  adding={busy}
                  selectedVariants={selectedVariants}
                  onSelectVariant={(productId, variantId) =>
                    setSelectedVariants((current) => ({ ...current, [productId]: variantId }))
                  }
                  onAdd={(product) => void add(product)}
                  onDelete={setDeleting}
                />
                {/* As in the form of a personal product: only a card of exactly this name forbids one. */}
                {!searching && !notAdded && !found.some(({ match }) => match === 'exact') && (
                  <div className="px-4 pb-4">{createButton(found)}</div>
                )}
              </>
            ) : searching ? (
              <p className="p-4 text-center text-gray-500">{tCatalog('search.searching')}</p>
            ) : query.isError ? (
              <div className="p-4 text-center">
                <p role="alert" className="mb-3 text-red-600">
                  {tCatalog('shared.searchFailed')}
                </p>
                <button
                  type="button"
                  onClick={() => void query.refetch()}
                  className="min-h-11 text-blue-600 underline"
                >
                  {tCatalog('shared.searchRetry')}
                </button>
              </div>
            ) : (
              <div className="space-y-3 p-4 text-center wrap-anywhere">
                <p role="status" className="text-gray-500">
                  {t('list.nothingFound')}
                </p>
                {!notAdded && createButton([])}
                <p className="text-xs text-gray-500">
                  {tCatalog('search.aiHintCategory')}
                  <br />
                  {tCatalog('search.aiHintImage')}
                </p>
              </div>
            )}
          </div>
        )}
      </div>
      {deleting && (
        <DeleteFamilyProductDialog
          name={cardName(deleting, locale)}
          onDelete={() => products.remove(deleting.id)}
          onClose={closeQuestion}
        />
      )}
    </>
  );
}
