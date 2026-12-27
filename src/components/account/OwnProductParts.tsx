'use client';

import { useLocale, useTranslations } from 'next-intl';
import { SheetButton, SheetError } from '@/components/account/AccountSheet';
import { ProductImage } from '@/components/ui/ProductImage';
import type { OwnProductEditor } from '@/components/account/useOwnProductEditor';
import type { Locale } from '@/i18n/config';
import { shownName, type OwnProduct } from '@/lib/own-product';
import { productImageUrl } from '@/lib/product-image';

export function SignInAgain() {
  const t = useTranslations('account.products');
  return (
    <div className="space-y-2">
      <SheetError>{t('signedOut')}</SheetError>
      {/* A new page: the session of this one still looks signed in. */}
      <SheetButton onClick={() => window.location.assign('/login?callbackUrl=%2Faccount')}>
        {t('signIn')}
      </SheetButton>
    </div>
  );
}

/**
 * What a press has to tell, the same by the form, under a question and on the screen of a new
 * picture. `pair` is what that screen shows now: «again» sends no picture for another pair.
 */
export function EditorOutcome({
  editor,
  pair,
}: {
  editor: OwnProductEditor;
  pair?: { token: string; version: string };
}) {
  const t = useTranslations('account.products');
  const { message, busy } = editor;
  const deletion = editor.editing?.confirm === 'delete';
  const drawing = !!editor.editing?.drawing;

  switch (message?.kind) {
    case 'refused': {
      const token = message.sent?.change.pictureToken;
      const again = token
        ? pair?.token === token && pair.version === message.sent!.updatedAt
          ? () => editor.putPicture(token, message.sent!.updatedAt)
          : null
        : () => (message.sent?.change.removeImage ? editor.removePicture() : editor.save());
      return (
        <div className="space-y-2">
          <SheetError>
            {message.message}
            {message.minutes !== null && ` ${t('retryIn', { minutes: message.minutes })}`}
          </SheetError>
          {message.retry && again && (
            <SheetButton tone="light" aria-disabled={busy} onClick={again}>
              {t('again')}
            </SheetButton>
          )}
        </div>
      );
    }
    case 'signed-out':
      return <SignInAgain />;
    case 'conflict':
      return <SheetError>{t(drawing ? 'pictureConflict' : 'conflict')}</SheetError>;
    case 'not-saved':
      return (
        <SheetError>
          {t(message.deletion ? 'notDeleted' : message.picture ? 'notPut' : 'notSaved')}
        </SheetError>
      );
    case 'no-picture':
      return <SheetError>{message.message}</SheetError>;
    case 'pair-changed':
      return <SheetError>{t('pairChanged')}</SheetError>;
    case 'unknown':
      return message.checking ? (
        <p role="status" className="text-muted-foreground">
          {t('checking')}
        </p>
      ) : (
        <div className="space-y-2">
          <SheetError>
            {t(
              deletion
                ? 'unknownDelete'
                : message.sent?.change.pictureToken !== undefined
                  ? 'unknownPicture'
                  : 'unknownSave'
            )}
          </SheetError>
          <SheetButton
            tone="light"
            aria-disabled={busy}
            onClick={() => editor.checkAgain(message.sent)}
          >
            {t('checkAgain')}
          </SheetButton>
        </div>
      );
    case 'picture-removed':
    case 'picture-put':
      return (
        <p role="status" className="rounded-2xl bg-green-50 px-4 py-3 text-green-800">
          {t(message.kind === 'picture-removed' ? 'pictureRemoved' : 'pictureSet')}
        </p>
      );
    default:
      return null;
  }
}

/** Asks before something that cannot be taken back: the picture, or the whole product. */
export function OwnProductQuestion({
  editor,
  product,
}: {
  editor: OwnProductEditor;
  product: OwnProduct;
}) {
  const t = useTranslations('account.products');
  const tCommon = useTranslations('common');
  const locale = useLocale() as Locale;
  const { busy, editing } = editor;
  const deletion = editing?.confirm === 'delete';
  return (
    <div className="space-y-3">
      <p className="font-bold text-foreground">{shownName(product, locale)}</p>
      <p className="text-foreground">{t(deletion ? 'deleteText' : 'pictureText')}</p>
      <EditorOutcome editor={editor} />
      <SheetButton
        tone="danger"
        // Not `disabled`: it keeps the focus in the window until the answer.
        aria-disabled={busy}
        onClick={deletion ? editor.remove : editor.removePicture}
      >
        {t(busy ? (deletion ? 'deleting' : 'removing') : deletion ? 'delete' : 'removePicture')}
      </SheetButton>
      <SheetButton tone="light" disabled={busy} onClick={() => editor.ask(null)}>
        {tCommon('cancel')}
      </SheetButton>
    </div>
  );
}

/**
 * Asks before the old picture gives way to the new one (FR-25). The answer is about the two pictures
 * that are on the screen: the sheet takes the question back when one of them changes.
 */
export function ReplacePictureQuestion({
  editor,
  product,
  newUrl,
}: {
  editor: OwnProductEditor;
  product: OwnProduct;
  newUrl: string;
}) {
  const t = useTranslations('account.products');
  const tPicture = useTranslations('catalog.personalPicture');
  const tCommon = useTranslations('common');
  const locale = useLocale() as Locale;
  const { busy, editing } = editor;
  const pair = editing?.drawing?.confirm;
  const pictures = [
    { src: productImageUrl(product, locale), label: tPicture('currentPicture') },
    { src: newUrl, label: tPicture('newPicture') },
  ];
  return (
    <div className="space-y-3">
      <p className="font-bold text-foreground">{shownName(product, locale)}</p>
      <div className="flex flex-wrap justify-center gap-[12px]">
        {pictures.map(({ src, label }) => (
          <figure key={label} className="flex flex-col items-center gap-1">
            <ProductImage
              src={src}
              alt=""
              size={120}
              className="size-[120px]"
              placeholderLabel={label}
            />
            <figcaption className="text-sm text-muted-foreground">{label}</figcaption>
          </figure>
        ))}
      </div>
      <p className="text-foreground">{t('replaceText')}</p>
      <EditorOutcome editor={editor} />
      <SheetButton
        tone="danger"
        // Not `disabled`: it keeps the focus in the window until the answer.
        aria-disabled={busy}
        onClick={() => pair && editor.putPicture(pair.token, pair.version)}
      >
        {busy ? tPicture('putting') : t('replacePicture')}
      </SheetButton>
      <SheetButton tone="light" disabled={busy} onClick={() => editor.confirmPicture(null)}>
        {tCommon('cancel')}
      </SheetButton>
    </div>
  );
}
