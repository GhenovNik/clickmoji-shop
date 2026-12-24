'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { ChevronRight } from 'lucide-react';
import { Avatar } from '@/components/ui/Avatar';
import { parseAccountName } from '@/lib/validation/account-name';
import AccountSheet, { SheetButton, SheetError, sheetInputClassName } from './AccountSheet';
import { AvatarChoice } from './AvatarSheet';
import { readAccountError, useAccountErrorText, type AccountError } from './account-errors';
import type { AccountProfile } from './account-profile';

interface EditProfileSheetProps {
  profile: AccountProfile;
  onClose: () => void;
  onSaved: (name: string) => void;
  onAvatarSaved: (image: string) => void;
}

// The choice of an avatar takes the place of the form in the same sheet and gives it back, so the
// name that is being typed stays.
export default function EditProfileSheet({
  profile,
  onClose,
  onSaved,
  onAvatarSaved,
}: EditProfileSheetProps) {
  const t = useTranslations('account');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const errorText = useAccountErrorText();
  const [name, setName] = useState(profile.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AccountError | null>(null);
  const [choosingAvatar, setChoosingAvatar] = useState(false);
  const [avatarSaved, setAvatarSaved] = useState(false);
  const avatarRowRef = useRef<HTMLButtonElement>(null);
  const wasChoosing = useRef(false);

  // Runs after the effect of the sheet, which has put the focus on the cross.
  useEffect(() => {
    if (wasChoosing.current && !choosingAvatar) avatarRowRef.current?.focus();
    wasChoosing.current = choosingAvatar;
  }, [choosingAvatar]);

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

  if (choosingAvatar) {
    const closeChoice = () => setChoosingAvatar(false);
    return (
      <AccountSheet title={t('avatar.title')} onClose={closeChoice} busy={saving} view="avatar">
        <AvatarChoice
          profile={profile}
          saving={saving}
          onSavingChange={setSaving}
          onCancel={closeChoice}
          onSaved={(image) => {
            onAvatarSaved(image);
            setAvatarSaved(true);
            closeChoice();
          }}
        />
      </AccountSheet>
    );
  }

  return (
    <AccountSheet title={t('menu.editProfile')} onClose={onClose} busy={saving} view="profile">
      <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
        <div>
          <button
            ref={avatarRowRef}
            type="button"
            disabled={saving}
            onClick={() => {
              setAvatarSaved(false);
              setChoosingAvatar(true);
            }}
            className="flex w-full items-center gap-[12px] rounded-2xl border border-border px-[12px] py-[10px] text-left font-bold leading-tight text-foreground transition-colors hover:bg-slate-50"
          >
            <Avatar userId={profile.id} image={profile.image} />
            <span className="min-w-0 flex-1">{t('avatar.change')}</span>
            <ChevronRight size={19} className="shrink-0 text-slate-500" aria-hidden="true" />
          </button>
          <div role="status">
            {avatarSaved && (
              <p className="mt-2 rounded-xl bg-green-50 px-4 py-3 text-sm text-green-800">
                {t('avatar.saved')}
              </p>
            )}
          </div>
        </div>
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
          <dd className="hyphens-none">{profile.email}</dd>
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
