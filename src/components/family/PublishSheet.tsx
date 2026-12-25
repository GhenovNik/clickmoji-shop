'use client';

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Check, UsersRound } from 'lucide-react';
import AccountSheet, { SheetButton, SheetError } from '@/components/account/AccountSheet';
import { Avatar } from '@/components/ui/Avatar';
import type { FamilyView } from '@/lib/family/membership';

/** Asks who will buy before a list is published. The whole family is chosen at first. */
export default function PublishSheet({
  members,
  publishing,
  error,
  onChoose,
  onPublish,
  onClose,
}: {
  members: FamilyView['members'];
  publishing: boolean;
  /** The refusal of the last press. */
  error: ReactNode;
  onChoose: () => void;
  onPublish: (assigneeId: string | null) => void;
  onClose: () => void;
}) {
  const t = useTranslations('family');
  const tCommon = useTranslations('common');
  const [chosen, setChosen] = useState<string | null>(null);
  // The chosen person has left while the window is open. Nobody is chosen in that place: the list
  // must not go to the whole family by a press that was meant for one person.
  const gone = chosen !== null && !members.some(({ id }) => id === chosen);

  const option = (id: string | null, name: string, picture: ReactNode) => (
    <label
      key={id ?? 'everyone'}
      className="relative flex min-h-14 items-center gap-[12px] rounded-2xl border-2 border-slate-200 px-[10px] py-1.5 transition-colors has-checked:border-primary has-checked:bg-primary/10 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary"
    >
      {/* The whole row is the radio button; what it looks like is around it. */}
      <input
        type="radio"
        name="familyBuyer"
        checked={chosen === id}
        onChange={() => {
          setChosen(id);
          onChoose();
        }}
        className="absolute inset-0 size-full cursor-pointer appearance-none rounded-2xl focus:outline-none"
      />
      {picture}
      <b className="min-w-0 flex-1 hyphens-none leading-snug">{name}</b>
      <span className="flex size-[22px] shrink-0 items-center justify-center rounded-full text-primary-foreground">
        {chosen === id && (
          <span className="flex size-full items-center justify-center rounded-full bg-primary">
            <Check size={13} strokeWidth={3.5} aria-hidden="true" />
          </span>
        )}
      </span>
    </label>
  );

  return (
    <AccountSheet title={t('buyer.title')} onClose={onClose} busy={publishing}>
      <div className="space-y-3.5">
        <fieldset disabled={publishing} aria-label={t('buyer.title')} className="min-w-0 space-y-2">
          {option(
            null,
            t('buyer.everyone'),
            <span className="flex size-[44px] shrink-0 items-center justify-center rounded-full bg-green-100 text-green-800">
              <UsersRound size={22} aria-hidden="true" />
            </span>
          )}
          {members.map(({ id, name, image, me }) =>
            option(
              id,
              `${name?.trim() || t('sheet.member')}${me ? ` · ${t('sheet.you')}` : ''}`,
              <Avatar userId={id} image={image} />
            )
          )}
        </fieldset>
        {gone ? <SheetError>{t('errors.buyerNotFound')}</SheetError> : error}
        <div className="space-y-2.5">
          <SheetButton disabled={publishing || gone} onClick={() => onPublish(chosen)}>
            {t(publishing ? 'list.publishing' : 'list.publish')}
          </SheetButton>
          <SheetButton tone="light" disabled={publishing} onClick={onClose}>
            {tCommon('cancel')}
          </SheetButton>
        </div>
      </div>
    </AccountSheet>
  );
}
