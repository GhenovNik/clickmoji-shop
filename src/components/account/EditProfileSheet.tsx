'use client';

import { useState, type FormEvent } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { parseAccountName } from '@/lib/validation/account-name';
import AccountSheet, { SheetButton, SheetError, sheetInputClassName } from './AccountSheet';
import { readAccountError, useAccountErrorText, type AccountError } from './account-errors';
import type { AccountProfile } from './account-profile';

interface EditProfileSheetProps {
  profile: AccountProfile;
  onClose: () => void;
  onSaved: (name: string) => void;
}

export default function EditProfileSheet({ profile, onClose, onSaved }: EditProfileSheetProps) {
  const t = useTranslations('account');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const errorText = useAccountErrorText();
  const [name, setName] = useState(profile.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AccountError | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const parsed = parseAccountName(name);
    if ('issue' in parsed) {
      setError({ code: 'NAME_INVALID', issue: parsed.issue });
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const res = await fetch('/api/account', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: parsed.name }),
      });
      if (!res.ok) {
        setError(await readAccountError(res, { code: 'PROFILE_UPDATE_FAILED' }));
        return;
      }
      // The stored name, not the typed one: only this answer says that it was saved.
      const saved = ((await res.json()) as { user?: { name?: unknown } } | null)?.user?.name;
      if (typeof saved !== 'string') {
        setError({ code: 'PROFILE_UPDATE_FAILED' });
        return;
      }
      onSaved(saved);
    } catch {
      setError({ code: 'PROFILE_UPDATE_FAILED' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AccountSheet title={t('menu.editProfile')} onClose={onClose} busy={saving}>
      <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
        <div>
          <label htmlFor="accountName" className="mb-1.5 block font-bold text-foreground">
            {t('profile.nameLabel')}
          </label>
          <input
            id="accountName"
            name="accountName"
            type="text"
            autoComplete="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            aria-invalid={error?.code === 'NAME_INVALID'}
            aria-describedby={error ? 'accountNameError' : undefined}
            className={sheetInputClassName}
          />
        </div>
        {error && <SheetError id="accountNameError">{errorText(error)}</SheetError>}

        <dl className="rounded-2xl bg-slate-100/70 p-3.5">
          <dt className="text-[0.9375rem] text-muted-foreground">{t('profile.emailLabel')}</dt>
          <dd className="[overflow-wrap:anywhere]">{profile.email}</dd>
          <dt className="mt-1.5 text-[0.9375rem] text-muted-foreground">
            {t('profile.createdAtLabel')}
          </dt>
          <dd>
            {format.dateTime(new Date(profile.createdAt), {
              day: 'numeric',
              month: 'long',
              year: 'numeric',
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            })}
          </dd>
        </dl>

        <div className="space-y-1.5">
          <SheetButton type="submit" disabled={saving}>
            {saving ? t('edit.saving') : tCommon('save')}
          </SheetButton>
          <SheetButton tone="plain" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </SheetButton>
        </div>
      </form>
    </AccountSheet>
  );
}
