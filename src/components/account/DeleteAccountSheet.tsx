'use client';

import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import AccountSheet, { SheetButton, SheetError, sheetInputClassName } from './AccountSheet';
import PasswordField from './PasswordField';
import { readAccountError, useAccountErrorText, type AccountError } from './account-errors';

interface DeleteAccountSheetProps {
  hasPassword: boolean;
  onClose: () => void;
  onDeleted: () => void;
}

export default function DeleteAccountSheet({
  hasPassword,
  onClose,
  onDeleted,
}: DeleteAccountSheetProps) {
  const t = useTranslations('account');
  const tCommon = useTranslations('common');
  const errorText = useAccountErrorText();
  const [confirmation, setConfirmation] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<AccountError | null>(null);
  const phraseWord = t('delete.phraseWord');

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deleting || !confirmation.trim()) return;

    setError(null);
    setDeleting(true);
    try {
      const res = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(hasPassword ? { password: confirmation } : { confirmation }),
      });
      if (!res.ok) {
        setError(await readAccountError(res, { code: 'DELETE_FAILED' }));
        return;
      }
      onDeleted();
    } catch {
      setError({ code: 'DELETE_FAILED' });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <AccountSheet title={t('delete.title')} onClose={onClose} busy={deleting}>
      <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
        <p className="text-muted-foreground">{t('delete.description')}</p>
        {hasPassword ? (
          <PasswordField
            id="deletePassword"
            label={t('delete.passwordLabel')}
            placeholder={t('delete.passwordPlaceholder')}
            autoComplete="current-password"
            value={confirmation}
            onChange={setConfirmation}
          />
        ) : (
          <div>
            <label htmlFor="deleteConfirmation" className="mb-1.5 block font-bold text-foreground">
              {t('delete.phrasePrompt', { word: phraseWord })}
            </label>
            <input
              id="deleteConfirmation"
              name="deleteConfirmation"
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              required
              placeholder={phraseWord}
              className={sheetInputClassName}
            />
          </div>
        )}
        {error && <SheetError>{errorText(error)}</SheetError>}
        <div className="space-y-2.5">
          <SheetButton type="submit" tone="danger" disabled={deleting || !confirmation.trim()}>
            {deleting ? t('delete.submitting') : t('delete.submit')}
          </SheetButton>
          <SheetButton tone="light" onClick={onClose} disabled={deleting}>
            {tCommon('cancel')}
          </SheetButton>
        </div>
      </form>
    </AccountSheet>
  );
}
