'use client';

import { useEffect, useRef } from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { UserRound } from 'lucide-react';
import { SheetButton, SheetError } from '@/components/account/AccountSheet';
import { Avatar } from '@/components/ui/Avatar';
import LoadFailed from '@/components/ui/LoadFailed';
import { useFamilyJournal } from '@/hooks/family/useFamilyJournal';
import type { Locale } from '@/i18n/config';
import { localizedNamePair } from '@/lib/catalog-name';
import type { FamilyJournalEntry } from '@/lib/family/journal';
import { useActorName } from './useActorName';

const midnight = (at: number, daysBefore = 0) => {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysBefore).getTime();
};

/** The entries under the day of the reader on which they happened, in the order they came. */
function byDay(entries: FamilyJournalEntry[]) {
  const days: { day: number; entries: FamilyJournalEntry[] }[] = [];
  for (const entry of entries) {
    const day = midnight(entry.at);
    const last = days.at(-1);
    if (last?.day === day) last.entries.push(entry);
    else days.push({ day, entries: [entry] });
  }
  return days;
}

/** Who did what and when with the shared lists. It stands in the sheet of a present member. */
export default function FamilyJournal({ membership }: { membership: string }) {
  const t = useTranslations('family.journal');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const journal = useFamilyJournal(membership);
  const { entries, readAt, loadingOlder, hasOlder } = journal;

  // The button may be gone with the last page, and the new rows are above it: the focus goes to the
  // first of them, where reading goes on.
  const sectionRef = useRef<HTMLElement>(null);
  const lastBefore = useRef<string | null>(null);
  const count = entries?.length ?? 0;
  useEffect(() => {
    if (loadingOlder || lastBefore.current === null) return;
    const rows = [...(sectionRef.current?.querySelectorAll<HTMLElement>('li') ?? [])];
    const index = rows.findIndex(({ dataset }) => dataset.entry === lastBefore.current);
    lastBefore.current = null;
    if (index >= 0) rows[index + 1]?.focus({ preventScroll: true });
  }, [loadingOlder, count]);

  if (!entries) {
    return journal.failed ? (
      <LoadFailed onRetry={journal.retry} />
    ) : (
      <p role="status" className="py-4 text-center text-muted-foreground">
        {tCommon('loading')}
      </p>
    );
  }

  const today = midnight(readAt);
  const heading = (day: number) => {
    if (day === today) return t('today');
    if (day === midnight(readAt, 1)) return t('yesterday');
    return format.dateTime(new Date(day), {
      day: 'numeric',
      month: 'long',
      ...(new Date(day).getFullYear() !== new Date(today).getFullYear() && { year: 'numeric' }),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  };
  return (
    <section ref={sectionRef} aria-label={t('title')} className="space-y-4">
      {byDay(entries).map(({ day, entries: ofDay }) => (
        <div key={day}>
          <h3 className="mb-1 font-heading text-[1.0625rem] font-bold">{heading(day)}</h3>
          <ul className="divide-y divide-border">
            {ofDay.map((entry) => (
              <JournalRow key={entry.id} entry={entry} />
            ))}
          </ul>
        </div>
      ))}
      {journal.olderError && <SheetError>{journal.olderError}</SheetError>}
      {hasOlder && (
        <SheetButton
          tone="light"
          aria-busy={loadingOlder}
          onClick={() => {
            if (loadingOlder) return;
            lastBefore.current = entries.at(-1)?.id ?? null;
            void journal.loadOlder();
          }}
        >
          {loadingOlder ? tCommon('loading') : t('older')}
        </SheetButton>
      )}
    </section>
  );
}

function JournalRow({ entry }: { entry: FamilyJournalEntry }) {
  const t = useTranslations('family.journal');
  const tLists = useTranslations('family.lists');
  const format = useFormatter();
  const locale = useLocale() as Locale;
  const actorName = useActorName();
  const { type, actor, subject, product, bought, listName } = entry;

  // A departure of the own accord is told about the person who left.
  const person = actor ?? subject;
  let text;
  if (type === 'unknown' || type === 'member_account_deleted' || !person) {
    text = t(type === 'member_account_deleted' ? 'accountDeleted' : 'unknown');
  } else {
    const names = product && localizedNamePair(product, locale);
    text = t.rich(`${person.me ? 'own' : 'other'}.${type}`, {
      name: actorName(person),
      product: names?.primary ?? '',
      quoted: (chunks) => <span lang={names?.primaryLang}>{chunks}</span>,
    });
  }
  const details = [
    type === 'member_removed' && subject && (subject.me ? t('you') : actorName(subject)),
    listName && t('list', { name: listName }),
    bought && tLists('progress', { bought: bought.count, total: bought.total }),
  ].filter((detail): detail is string => Boolean(detail));

  return (
    <li
      data-entry={entry.id}
      tabIndex={-1}
      className="flex min-h-14 items-center gap-[12px] py-[13px] focus:outline-none"
    >
      {person?.id ? (
        <Avatar userId={person.id} image={person.image} />
      ) : (
        // Nobody to show: the account is gone, or the event names no person.
        <span className="flex size-[44px] shrink-0 items-center justify-center rounded-full bg-slate-100 text-muted-foreground">
          <UserRound size={20} aria-hidden="true" />
        </span>
      )}
      <span className="min-w-0 flex-1 leading-snug">
        <b className="block hyphens-none">{text}</b>
        <small className="block text-[0.875rem] text-muted-foreground">
          {details.map((detail) => `${detail} · `)}
          <time dateTime={new Date(entry.at).toISOString()}>
            {format.dateTime(new Date(entry.at), {
              hour: 'numeric',
              minute: '2-digit',
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            })}
          </time>
        </small>
      </span>
    </li>
  );
}
