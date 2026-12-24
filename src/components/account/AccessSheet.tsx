'use client';

import { useState, type FormEvent } from 'react';
import { signIn } from 'next-auth/react';
import { useTranslations } from 'next-intl';
import { GOOGLE_LINK_START_FIELD, GOOGLE_LINK_START_VALUE } from '@/lib/google-link-intent';
import { getPasswordIssue, PASSWORD_MIN_LENGTH } from '@/lib/validation/password';
import AccountSheet, { SheetButton, SheetError } from './AccountSheet';
import PasswordField from './PasswordField';
import { readAccountError, useAccountErrorText, type AccountError } from './account-errors';
import type { AccountProfile } from './account-profile';

interface AccessSheetProps {
  profile: AccountProfile;
  googleEnabled: boolean;
  onClose: () => void;
  onPasswordChanged: () => void;
  onGoogleLinkStart: () => void;
}

export default function AccessSheet({
  profile,
  googleEnabled,
  onClose,
  onPasswordChanged,
  onGoogleLinkStart,
}: AccessSheetProps) {
  const t = useTranslations('account');
  const tAuth = useTranslations('auth');
  const tCommon = useTranslations('common');
  const errorText = useAccountErrorText();

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AccountError | null>(null);
  const [linking, setLinking] = useState(false);
  const [linkFailed, setLinkFailed] = useState(false);
  const busy = saving || linking;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setError({ code: 'CURRENT_PASSWORD_REQUIRED' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setError({ code: 'PASSWORDS_MISMATCH' });
      return;
    }
    const issue = getPasswordIssue(newPassword);
    if (issue) {
      setError({ code: 'PASSWORD_INVALID', issue });
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const res = await fetch('/api/account/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!res.ok) {
        setError(await readAccountError(res, { code: 'PASSWORD_UPDATE_FAILED' }));
        return;
      }
      onPasswordChanged();
    } catch {
      setError({ code: 'PASSWORD_UPDATE_FAILED' });
    } finally {
      setSaving(false);
    }
  }

  async function handleGoogleLink() {
    onGoogleLinkStart();
    setLinkFailed(false);
    setLinking(true);
    try {
      await signIn('google', {
        callbackUrl: '/account',
        [GOOGLE_LINK_START_FIELD]: GOOGLE_LINK_START_VALUE,
      });
    } catch {
      setLinkFailed(true);
    } finally {
      setLinking(false);
    }
  }

  return (
    <AccountSheet title={t('menu.access')} onClose={onClose} busy={busy}>
      <div className="space-y-5">
        {profile.hasPassword ? (
          <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
            <h3 className="font-heading text-lg font-semibold text-foreground">
              {t('password.title')}
            </h3>
            <PasswordField
              id="currentPassword"
              label={t('password.currentLabel')}
              placeholder={t('password.currentPlaceholder')}
              autoComplete="current-password"
              value={currentPassword}
              onChange={setCurrentPassword}
            />
            <PasswordField
              id="newPassword"
              label={t('password.newLabel')}
              placeholder={tAuth('common.passwordMinPlaceholder', { min: PASSWORD_MIN_LENGTH })}
              autoComplete="new-password"
              value={newPassword}
              onChange={setNewPassword}
            />
            <PasswordField
              id="confirmNewPassword"
              label={t('password.confirmLabel')}
              placeholder={tAuth('common.confirmPasswordPlaceholder')}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={setConfirmPassword}
            />
            {error && <SheetError>{errorText(error)}</SheetError>}
            <SheetButton type="submit" disabled={busy}>
              {saving ? t('password.submitting') : t('password.submit')}
            </SheetButton>
          </form>
        ) : (
          <div className="space-y-1 rounded-2xl bg-blue-50 p-4 text-blue-900">
            <h3 className="font-bold">{t('password.googleNoticeTitle')}</h3>
            <p>{t('password.googleNoticeBody')}</p>
          </div>
        )}

        {(profile.hasGoogle || googleEnabled) && (
          <section className="space-y-2.5 border-t border-border pt-4">
            <h3 className="font-heading text-lg font-semibold text-foreground">
              {t('profile.signInMethodGoogle')}
            </h3>
            {profile.hasGoogle ? (
              <p className="text-muted-foreground">{t('google.linked')}</p>
            ) : (
              <SheetButton tone="light" disabled={busy} onClick={handleGoogleLink}>
                {t('google.link')}
              </SheetButton>
            )}
            {linkFailed && <SheetError>{t('google.failed')}</SheetError>}
          </section>
        )}

        <SheetButton tone="plain" onClick={onClose} disabled={busy}>
          {profile.hasPassword ? tCommon('cancel') : tCommon('close')}
        </SheetButton>
      </div>
    </AccountSheet>
  );
}
