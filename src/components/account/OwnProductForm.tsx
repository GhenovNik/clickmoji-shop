'use client';

import { useEffect, useId, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { SheetButton, sheetInputClassName } from '@/components/account/AccountSheet';
import { EditorOutcome } from '@/components/account/OwnProductParts';
import type { OwnProductEditor } from '@/components/account/useOwnProductEditor';
import { LocalizedName, VariantSuffix } from '@/components/ui/LocalizedName';
import { ProductImage } from '@/components/ui/ProductImage';
import { useCatalogCategories } from '@/hooks/useCatalogCategories';
import type { Locale } from '@/i18n/config';
import { localizedName, namesOf } from '@/lib/catalog-name';
import { shownName, type OwnProduct } from '@/lib/own-product';
import { cardId, cardImageUrl } from '@/lib/product-card';
import { productImageUrl } from '@/lib/product-image';
import { cn } from '@/lib/utils';
import { usePersonalPicture } from '@/store/personalPicture';

/** The name, the category and the picture of one own product. */
export default function OwnProductForm({
  editor,
  product,
}: {
  editor: OwnProductEditor;
  product: OwnProduct;
}) {
  const t = useTranslations('account.products');
  const tCommon = useTranslations('common');
  const locale = useLocale() as Locale;
  const id = useId();
  const categories = useCatalogCategories();
  const tPicture = useTranslations('catalog.personalPicture');
  const { info, infoFailed, offered, load, openFor } = usePersonalPicture();
  const { editing, message, busy, changes } = editor;

  // Whether a picture can be made, and how many are left, is what the server says now.
  useEffect(() => void load(), [load]);

  if (!editing) return null;

  const draw = () => {
    openFor(product.id, shownName(product, locale));
    editor.draw(true);
  };

  const current = message?.kind === 'conflict' ? message.product : null;
  const choice = message?.kind === 'choice' ? message : null;
  // Until the categories are read, the only one to choose is the present one.
  const options = categories.data?.some(({ id }) => id === editing.categoryId)
    ? categories.data
    : [product.category, ...(categories.data ?? []).filter((one) => one.id !== product.categoryId)];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // The similar cards are turned down only by the button that says so.
    editor.save();
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <ProductImage
        src={productImageUrl(product, locale)}
        alt=""
        size={96}
        className="mx-auto size-[96px]"
      />
      {infoFailed
        ? // Only to those who were offered pictures: to the others there is nothing to say.
          offered && (
            <div role="alert" className="text-center text-sm text-red-700">
              <p>{tPicture('loadFailed')}</p>
              <button
                type="button"
                onClick={() => void load()}
                className="min-h-11 font-bold underline"
              >
                {tPicture('retry')}
              </button>
            </div>
          )
        : info?.enabled && (
            <div className="space-y-1 text-center">
              <SheetButton tone="light" data-new-picture="" disabled={busy} onClick={draw}>
                {t(product.hasPicture ? 'replacePicture' : 'createPicture')}
              </SheetButton>
              {info.attempts && (
                <p className="text-sm text-muted-foreground">
                  {tPicture('attemptsLeft', {
                    left: info.attempts.left,
                    limit: info.attempts.limit,
                  })}
                </p>
              )}
            </div>
          )}
      {product.hasPicture && (
        <SheetButton tone="plain" disabled={busy} onClick={() => editor.ask('picture')}>
          {t('removePicture')}
        </SheetButton>
      )}

      <div>
        <label htmlFor={`${id}-name`} className="mb-1 block font-bold text-foreground">
          {t('nameLabel')}
        </label>
        {/* A long name wraps, so that all of it is seen; it is still one line: Enter saves. */}
        <textarea
          id={`${id}-name`}
          value={editing.name}
          onChange={(event) => editor.type({ name: event.target.value.replace(/[\r\n]+/g, ' ') })}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
          aria-describedby={`${id}-hint`}
          autoComplete="off"
          maxLength={120}
          rows={Math.max(1, Math.ceil(editing.name.length / 24))}
          // Not `disabled`: the field keeps the focus while the change is sent.
          readOnly={busy}
          className={cn(sheetInputClassName, 'resize-none [field-sizing:content]')}
        />
        <p id={`${id}-hint`} className="mt-1 text-sm text-muted-foreground">
          {t('nameHint')}
        </p>
        {current && (
          <p className="mt-1 text-sm font-bold text-foreground">
            {t('current', { value: shownName(current, locale) })}
          </p>
        )}
      </div>

      <div>
        <label htmlFor={`${id}-category`} className="mb-1 block font-bold text-foreground">
          {t('categoryLabel')}
        </label>
        <select
          id={`${id}-category`}
          value={editing.categoryId}
          onChange={(event) => editor.type({ categoryId: event.target.value })}
          disabled={busy}
          className={sheetInputClassName}
        >
          {options.map((category) => (
            <option key={category.id} value={category.id}>
              {localizedName(category, locale)}
            </option>
          ))}
        </select>
        {categories.isError && (
          <div role="alert" className="mt-1 text-sm text-red-700">
            <p>{t('categoriesFailed')}</p>
            <button
              type="button"
              onClick={() => void categories.refetch()}
              className="min-h-11 font-bold underline"
            >
              {t('again')}
            </button>
          </div>
        )}
        {current && (
          <p className="mt-1 text-sm font-bold text-foreground">
            {t('current', { value: localizedName(current.category, locale) })}
          </p>
        )}
      </div>

      <EditorOutcome editor={editor} />

      {choice && (
        <div className="space-y-2">
          <p role="alert" className="text-foreground">
            {t(choice.canReject ? 'similar' : 'taken')}
          </p>
          <ul aria-label={t('cards')} className="space-y-2">
            {choice.cards.map((card) => (
              <li
                key={cardId(card)}
                className="flex items-center gap-3 rounded-2xl border border-border px-3 py-2"
              >
                <ProductImage
                  src={cardImageUrl(card, locale)}
                  alt=""
                  size={40}
                  className="size-[40px] shrink-0"
                />
                <span className="min-w-0 flex-1">
                  <LocalizedName
                    names={namesOf(card)}
                    locale={locale}
                    primaryOnly
                    primaryClassName="block font-bold text-foreground"
                    suffix={
                      card.matchedVariant && (
                        <VariantSuffix names={namesOf(card.matchedVariant)} locale={locale} />
                      )
                    }
                  />
                  <span className="block text-sm text-muted-foreground">
                    {localizedName(card.category, locale)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {choice.canReject && (
            <SheetButton
              tone="light"
              aria-disabled={busy}
              onClick={() => editor.save(choice.cards)}
            >
              {t('keepMine')}
            </SheetButton>
          )}
        </div>
      )}

      <SheetButton type="submit" disabled={!changes} aria-disabled={busy}>
        {t(busy ? 'saving' : 'save')}
      </SheetButton>
      <SheetButton tone="light" disabled={busy} onClick={() => editor.leave(null)}>
        {tCommon('cancel')}
      </SheetButton>
      <SheetButton
        tone="plain"
        disabled={busy}
        onClick={() => editor.ask('delete')}
        className="text-red-700 hover:text-red-800"
      >
        {t('delete')}
      </SheetButton>
    </form>
  );
}
