'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import AccountSheet, {
  SheetButton,
  SheetError,
  sheetInputClassName,
} from '@/components/account/AccountSheet';
import OwnProductForm from '@/components/account/OwnProductForm';
import {
  EditorOutcome,
  OwnProductQuestion,
  ReplacePictureQuestion,
  SignInAgain,
} from '@/components/account/OwnProductParts';
import { useOwnProductEditor, type Left } from '@/components/account/useOwnProductEditor';
import LoadFailed from '@/components/ui/LoadFailed';
import { PersonalPicturePanel } from '@/components/products/PersonalPicture';
import { ProductImage } from '@/components/ui/ProductImage';
import { Skeleton } from '@/components/ui/Skeleton';
import { OwnProductsReadError, useOwnProducts } from '@/hooks/useOwnProducts';
import { localizedName } from '@/lib/catalog-name';
import type { Locale } from '@/i18n/config';
import { shownName, type OwnProduct } from '@/lib/own-product';
import { eraseDraftOfOthers, readDraft } from '@/lib/own-product-draft';
import { productImageUrl } from '@/lib/product-image';
import { usePersonalPicture } from '@/store/personalPicture';

const comparable = (text: string) => text.toLocaleLowerCase().replaceAll('ё', 'е');

/** «Account → My products»: the list, the form of one product and its two questions. */
export default function MyProductsSheet({
  accountId,
  onClose,
}: {
  accountId: string;
  onClose: () => void;
}) {
  const t = useTranslations('account.products');
  const locale = useLocale() as Locale;
  const { data, error, isFetching, refetch } = useOwnProducts();
  const [term, setTerm] = useState('');
  const [left, setLeft] = useState<Left | null>(null);
  // Which row gets the focus when the list is shown again.
  const [focusId, setFocusId] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const [draft] = useState(() => {
    const kept = readDraft();
    return kept?.accountId === accountId ? kept : null;
  });

  // A draft of another account is of no use here, and would keep this one from being written.
  useEffect(() => eraseDraftOfOthers(accountId), [accountId]);

  const products = data?.products ?? [];
  const found = products.filter((product) =>
    [product.name, product.nameEn, product.nameEs ?? ''].some((name) =>
      comparable(name).includes(comparable(term.trim()))
    )
  );

  const editor = useOwnProductEditor({
    accountId,
    draft,
    onLeft: (next) => {
      setLeft(next);
      if (next.notice !== 'deleted' && next.notice !== 'gone') return setFocusId(next.productId);
      // The neighbour of the row that is gone; the cross of the window when there is none.
      const at = found.findIndex(({ id }) => id === next.productId);
      setFocusId((found[at + 1] ?? found[at - 1])?.id ?? null);
    },
  });
  const { editing, busy } = editor;
  const product = editing && products.find(({ id }) => id === editing.productId);

  // What the list tells about the product of the form, once it is read anew.
  const otherAccount = !!data && data.accountId !== accountId;
  const seenAccount = data?.accountId;
  const vanished = !!editing && !!data && !isFetching && !error && !product && !busy;
  const { leave } = editor;
  useEffect(() => {
    // Of the former account only: what the seen one has typed stays.
    if (otherAccount && seenAccount) eraseDraftOfOthers(seenAccount);
    if (editing && (otherAccount || vanished)) leave(otherAccount ? null : 'gone');
  }, [editing, otherAccount, seenAccount, vanished, leave]);

  useEffect(() => {
    if (editing || !focusId) return;
    // After the window has put the focus on its cross for the new view.
    queueMicrotask(() => rows.current.get(focusId)?.focus());
  }, [editing, focusId]);

  // The screen of a new picture of the form, and the question on it.
  const drawing = editing?.drawing ?? null;
  const draftPicture = usePersonalPicture((state) => state.info?.draft ?? null);
  const pictureProblem = usePersonalPicture((state) => state.problem);
  const closeFor = usePersonalPicture((state) => state.closeFor);
  const drawingFor = drawing ? editing!.productId : null;
  useEffect(() => {
    if (drawingFor) return closeFor;
  }, [drawingFor, closeFor]);

  // A press was refused because the product is gone: the list is read to tell it (FR-16).
  const refusedGone =
    pictureProblem?.code === 'personal_product_gone' && pictureProblem.productId === drawingFor;
  useEffect(() => {
    if (refusedGone) void refetch();
  }, [refusedGone, refetch]);

  // A confirmation speaks of the pictures it was asked about (FR-25).
  const pair = drawing?.confirm;
  const pairIsShown =
    !!pair &&
    pair.accountId === accountId &&
    pair.version === product?.updatedAt &&
    pair.token === draftPicture?.token;
  const { dropConfirmation } = editor;
  useEffect(() => {
    if (pair && !pairIsShown && !busy) dropConfirmation();
  }, [pair, pairIsShown, busy, dropConfirmation]);
  // While it is sent, the question stays: the answer takes the draft and changes the version.
  const asking = !!pair && !!draftPicture && (pairIsShown || busy);

  const view = !editing
    ? 'list'
    : (editing.confirm ?? (drawing ? (asking ? 'replace' : 'drawing') : 'edit'));
  const titles = {
    list: 'title',
    edit: 'editTitle',
    picture: 'pictureTitle',
    delete: 'deleteTitle',
    drawing: 'pictureNewTitle',
    replace: 'replaceTitle',
  } as const;

  // A step back gives the focus to the button that opened the step.
  const lastView = useRef<string>(view);
  useEffect(() => {
    const before = lastView.current;
    lastView.current = view;
    const opener =
      before === 'replace' && view === 'drawing'
        ? '[data-put-picture]'
        : before === 'drawing' && view === 'edit'
          ? '[data-new-picture]'
          : null;
    // After the window has put the focus on its cross for the new view.
    if (opener) queueMicrotask(() => document.querySelector<HTMLElement>(opener)?.focus());
  }, [view]);
  const signedOut = error instanceof OwnProductsReadError && error.signedOut;

  const back = () => {
    if (editing?.confirm) editor.ask(null);
    else if (view === 'replace') editor.confirmPicture(null);
    else if (drawing) editor.draw(false);
    else if (editing) editor.leave(null);
    else onClose();
  };

  const row = (one: OwnProduct) => (
    <li key={one.id}>
      <button
        ref={(element) => {
          if (element) rows.current.set(one.id, element);
          else rows.current.delete(one.id);
        }}
        type="button"
        onClick={() => {
          setLeft(null);
          setFocusId(null);
          editor.open(one);
        }}
        className="flex min-h-14 w-full items-center gap-3 rounded-2xl border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        <ProductImage
          src={productImageUrl(one, locale)}
          alt=""
          size={48}
          className="size-[48px] shrink-0"
        />
        <span className="min-w-0 flex-1">
          <span className="block font-bold text-foreground">{shownName(one, locale)}</span>
          <span className="block text-sm text-muted-foreground">
            {localizedName(one.category, locale)}
          </span>
        </span>
      </button>
    </li>
  );

  const list = () => {
    if (signedOut) return <SignInAgain />;
    if (!data) {
      return error && !isFetching ? (
        <LoadFailed onRetry={() => refetch()} />
      ) : (
        <div role="status" aria-label={t('loading')} className="space-y-2">
          {[0, 1, 2].map((item) => (
            <Skeleton key={item} className="h-16 w-full" />
          ))}
        </div>
      );
    }
    if (products.length === 0) {
      return (
        <div className="space-y-2 py-4 text-center">
          <p className="font-bold text-foreground">{t('empty')}</p>
          <p className="text-muted-foreground">{t('emptyHint')}</p>
        </div>
      );
    }
    return (
      <div className="space-y-3">
        <label className="block">
          <span className="sr-only">{t('searchLabel')}</span>
          <input
            type="search"
            value={term}
            onChange={(event) => setTerm(event.target.value)}
            placeholder={t('searchLabel')}
            autoComplete="off"
            className={sheetInputClassName}
          />
        </label>
        {found.length > 0 ? (
          <ul aria-label={t('title')} className="space-y-2">
            {found.map(row)}
          </ul>
        ) : (
          <div role="status" className="space-y-2 text-center">
            <p className="text-muted-foreground">{t('noResults')}</p>
            <SheetButton tone="light" onClick={() => setTerm('')}>
              {t('clear')}
            </SheetButton>
          </div>
        )}
      </div>
    );
  };

  const put = (token: string) => {
    if (!product) return;
    if (!product.hasPicture) return editor.putPicture(token, product.updatedAt);
    editor.confirmPicture({ accountId, version: product.updatedAt, token });
  };

  const screen =
    view === 'drawing' && product ? (
      <PersonalPicturePanel
        categoryId={product.categoryId}
        onBack={() => editor.draw(false)}
        replace={{
          productId: product.id,
          current: product.hasPicture ? productImageUrl(product, locale) : null,
          busy,
          onPut: put,
          outcome: (
            <EditorOutcome
              editor={editor}
              pair={
                draftPicture ? { token: draftPicture.token, version: product.updatedAt } : undefined
              }
            />
          ),
        }}
      />
    ) : null;

  return (
    <AccountSheet title={t(titles[view])} onClose={back} busy={busy} view={view} bare={!!screen}>
      {screen ?? (
        <div className="space-y-3 pb-2">
          {!editing ? (
            <>
              <div role="status">
                {(left?.notice === 'saved' || left?.notice === 'deleted') && (
                  <p className="rounded-2xl bg-green-50 px-4 py-3 text-green-800">
                    {t(left.notice)}
                  </p>
                )}
              </div>
              {left?.notice === 'gone' && <SheetError>{t('gone')}</SheetError>}
              {list()}
            </>
          ) : !product ? (
            // A draft whose product is not read yet, or cannot be.
            list()
          ) : view === 'replace' ? (
            <ReplacePictureQuestion
              editor={editor}
              product={product}
              newUrl={draftPicture!.imageUrl}
            />
          ) : editing.confirm ? (
            <OwnProductQuestion editor={editor} product={product} />
          ) : (
            <OwnProductForm editor={editor} product={product} />
          )}
        </div>
      )}
    </AccountSheet>
  );
}
