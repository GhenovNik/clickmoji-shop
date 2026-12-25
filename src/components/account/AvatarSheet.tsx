'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Camera, Check } from 'lucide-react';
import FamilyAvatarNote from '@/components/family/FamilyAvatarNote';
import { Avatar, CharacterPicture } from '@/components/ui/Avatar';
import { AVATAR_KEYS, currentAvatar, type AvatarKey } from '@/lib/avatars';
import { useFamilySwitch } from '@/providers/FamilySwitch';
import AccountSheet, { SheetButton, SheetError } from './AccountSheet';
import { readAccountError, useAccountErrorText, type AccountError } from './account-errors';
import type { AccountProfile } from './account-profile';
import { preparePhoto } from './prepare-photo';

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
  const { enabled: hasFamily } = useFamilySwitch();
  // Null: the picture is not a character. It is the stored one, or the photo that was just chosen.
  const [chosen, setChosen] = useState<AvatarKey | null>(() =>
    currentAvatar(profile.id, profile.image)
  );
  const [photo, setPhoto] = useState<{ blob: Blob; url: string } | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<AccountError | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // The last choice wins: a file that is still being read must not replace a later one.
  const choice = useRef(0);
  const previewRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => void (photo && URL.revokeObjectURL(photo.url)), [photo]);
  useEffect(() => () => void (choice.current += 1), []);

  // On a small screen or with large text the button of the photo is far from both.
  useEffect(() => {
    if (photo) previewRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [photo]);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  function chooseCharacter(key: AvatarKey) {
    choice.current += 1;
    setPreparing(false);
    setError(null);
    setPhoto(null);
    setChosen(key);
  }

  async function choosePhoto(file: File) {
    const current = (choice.current += 1);
    setError(null);
    setPreparing(true);
    const prepared = await preparePhoto(file);
    if (current !== choice.current) return;
    setPreparing(false);
    if ('issue' in prepared) {
      setError({ code: prepared.issue });
      return;
    }
    setPhoto({ blob: prepared.blob, url: URL.createObjectURL(prepared.blob) });
    setChosen(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || preparing || (!photo && !chosen)) return;
    const failed = { code: photo ? 'PHOTO_SAVE_FAILED' : 'PROFILE_UPDATE_FAILED' } as const;
    setError(null);
    onSavingChange(true);
    try {
      const res = photo
        ? await fetch('/api/account/photo', { method: 'PUT', body: photo.blob })
        : await fetch('/api/account', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar: chosen }),
          });
      if (!res.ok) {
        setError(await readAccountError(res, failed));
        return;
      }
      // The stored picture: only this answer says that it was saved.
      const saved = ((await res.json()) as { user?: { image?: unknown } } | null)?.user?.image;
      if (typeof saved !== 'string') {
        setError(failed);
        return;
      }
      onSaved(saved);
    } catch {
      setError(failed);
    } finally {
      onSavingChange(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
      <div
        ref={previewRef}
        data-testid="avatar-preview"
        className="mx-auto size-[102px] rounded-full bg-[#fff1cf] p-[5px]"
      >
        {chosen ? (
          <CharacterPicture character={chosen} className="size-full" />
        ) : (
          <Avatar userId={profile.id} image={photo?.url ?? profile.image} className="size-full" />
        )}
      </div>
      <fieldset disabled={saving} aria-label={t('avatar.title')} className="min-w-0">
        <div className="grid grid-cols-4 gap-[6px]">
          {AVATAR_KEYS.map((key) => (
            <div
              key={key}
              className="relative rounded-full border-2 border-slate-200 p-px transition-colors has-checked:border-primary has-checked:bg-primary/10 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary"
            >
              <CharacterPicture character={key} className="aspect-square h-auto w-full" />
              {/* The whole circle is the radio button; what it looks like is around it. */}
              <input
                type="radio"
                name="avatar"
                value={key}
                aria-label={t(`avatar.names.${key}`)}
                checked={chosen === key}
                onChange={() => chooseCharacter(key)}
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
      <SheetButton
        tone="light"
        disabled={saving}
        aria-busy={preparing}
        onClick={() => fileRef.current?.click()}
      >
        <Camera size={22} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          {t(preparing ? 'avatar.preparingPhoto' : 'avatar.choosePhoto')}
        </span>
      </SheetButton>
      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        data-testid="avatar-file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          // The same file can be chosen again after an error.
          event.target.value = '';
          if (file) void choosePhoto(file);
        }}
      />
      <span role="status" className="sr-only">
        {preparing ? t('avatar.preparingPhoto') : photo && t('avatar.photoChosen')}
      </span>
      {hasFamily && <FamilyAvatarNote />}
      {error && (
        <div ref={errorRef}>
          <SheetError>{errorText(error)}</SheetError>
        </div>
      )}
      <div className="space-y-1.5">
        <SheetButton type="submit" disabled={saving || preparing || (!photo && !chosen)}>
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
