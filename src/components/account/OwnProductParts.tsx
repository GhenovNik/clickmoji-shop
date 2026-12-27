'use client';

import { useLocale, useTranslations } from 'next-intl';
import { SheetButton, SheetError } from '@/components/account/AccountSheet';
import type { OwnProductEditor } from '@/components/account/useOwnProductEditor';
import type { Locale } from '@/i18n/config';
import { shownName, type OwnProduct } from '@/lib/own-product';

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

/** What a press has to tell, the same by the form and under the question of a deletion. */
export function EditorOutcome({ editor }: { editor: OwnProductEditor }) {
  const t = useTranslations('account.products');
  const { message, busy } = editor;
  const deletion = editor.editing?.confirm === 'delete';

  switch (message?.kind) {
    case 'refused':
      return (
        <div className="space-y-2">
          <SheetError>
            {message.message}
            {message.minutes !== null && ` ${t('retryIn', { minutes: message.minutes })}`}
          </SheetError>
          {message.retry && (
            <SheetButton
              tone="light"
              aria-disabled={busy}
              onClick={() =>
                message.sent?.change.removeImage ? editor.removePicture() : editor.save()
              }
            >
              {t('again')}
            </SheetButton>
          )}
        </div>
      );
    case 'signed-out':
      return <SignInAgain />;
    case 'conflict':
      return <SheetError>{t('conflict')}</SheetError>;
    case 'not-saved':
      return <SheetError>{t(message.deletion ? 'notDeleted' : 'notSaved')}</SheetError>;
    case 'unknown':
      return message.checking ? (
        <p role="status" className="text-muted-foreground">
          {t('checking')}
        </p>
      ) : (
        <div className="space-y-2">
          <SheetError>{t(deletion ? 'unknownDelete' : 'unknownSave')}</SheetError>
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
      return (
        <p role="status" className="rounded-2xl bg-green-50 px-4 py-3 text-green-800">
          {t('pictureRemoved')}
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
