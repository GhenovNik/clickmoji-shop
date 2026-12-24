'use client';

import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { Avatar, CharacterPicture } from '@/components/ui/Avatar';
import { AVATAR_KEYS, currentAvatar, type AvatarKey } from '@/lib/avatars';
import AccountSheet, { SheetButton, SheetError } from './AccountSheet';
import { readAccountError, useAccountErrorText, type AccountError } from './account-errors';
import type { AccountProfile } from './account-profile';

interface AvatarChoiceProps {
  profile: AccountProfile;
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onCancel: () => void;
  onSaved: (image: string) => void;
}

/** The content of the choice. The sheet of the profile shows it in place of its own form. */
export function AvatarChoice({
  profile,
  saving,
  onSavingChange,
  onCancel,
  onSaved,
}: AvatarChoiceProps) {
  const t = useTranslations('account');
  const tCommon = useTranslations('common');
  const errorText = useAccountErrorText();
  // Null: the person has a picture of Google and has not chosen a character instead of it.
  const [chosen, setChosen] = useState<AvatarKey | null>(() =>
    currentAvatar(profile.id, profile.image)
  );
  const [error, setError] = useState<AccountError | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !chosen) return;
    setError(null);
    onSavingChange(true);
    try {
      const res = await fetch('/api/account', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: chosen }),
      });
      if (!res.ok) {
        setError(await readAccountError(res, { code: 'PROFILE_UPDATE_FAILED' }));
        return;
      }
      // The stored picture: only this answer says that it was saved.
      const saved = ((await res.json()) as { user?: { image?: unknown } } | null)?.user?.image;
      if (typeof saved !== 'string') {
        setError({ code: 'PROFILE_UPDATE_FAILED' });
        return;
      }
      onSaved(saved);
    } catch {
      setError({ code: 'PROFILE_UPDATE_FAILED' });
    } finally {
      onSavingChange(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
      <div
        data-testid="avatar-preview"
        className="mx-auto size-[102px] rounded-full bg-[#fff1cf] p-[5px]"
      >
        {chosen ? (
          <CharacterPicture character={chosen} className="size-full" />
        ) : (
          <Avatar userId={profile.id} image={profile.image} className="size-full" />
        )}
      </div>
      <fieldset disabled={saving} className="min-w-0">
        <legend className="sr-only">{t('avatar.title')}</legend>
        <div className="grid grid-cols-4 gap-[6px]">
          {AVATAR_KEYS.map((key) => (
            <div
              key={key}
              className="relative aspect-square rounded-full border-2 border-slate-200 p-px transition-colors has-checked:border-primary has-checked:bg-primary/10 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary"
            >
              <CharacterPicture character={key} className="size-full" />
              {/* The whole circle is the radio button; what it looks like is around it. */}
              <input
                type="radio"
                name="avatar"
                value={key}
                aria-label={t(`avatar.names.${key}`)}
                checked={chosen === key}
                onChange={() => setChosen(key)}
                className="absolute inset-0 size-full cursor-pointer appearance-none rounded-full focus:outline-none"
              />
              {chosen === key && (
                <span className="pointer-events-none absolute bottom-0 right-0 flex size-[22px] items-center justify-center rounded-full border-2 border-white bg-primary text-primary-foreground">
                  <Check size={13} strokeWidth={3.5} aria-hidden="true" />
                </span>
              )}
            </div>
          ))}
        </div>
      </fieldset>
      {error && <SheetError>{errorText(error)}</SheetError>}
      <div className="space-y-1.5">
        <SheetButton type="submit" disabled={saving || !chosen}>
          {saving ? t('edit.saving') : tCommon('save')}
        </SheetButton>
        <SheetButton tone="plain" onClick={onCancel} disabled={saving}>
          {tCommon('cancel')}
        </SheetButton>
      </div>
    </form>
  );
}

interface AvatarSheetProps {
  profile: AccountProfile;
  onClose: () => void;
  onSaved: (image: string) => void;
}

export default function AvatarSheet({ profile, onClose, onSaved }: AvatarSheetProps) {
  const t = useTranslations('account');
  const [saving, setSaving] = useState(false);
  return (
    <AccountSheet title={t('avatar.title')} onClose={onClose} busy={saving}>
      <AvatarChoice
        profile={profile}
        saving={saving}
        onSavingChange={setSaving}
        onCancel={onClose}
        onSaved={onSaved}
      />
    </AccountSheet>
  );
}
