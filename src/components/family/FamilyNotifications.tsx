'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { ChevronRight } from 'lucide-react';
import LoadFailed from '@/components/ui/LoadFailed';
import { useFamilyNotifications } from '@/hooks/family/useFamilyNotifications';
import type { FamilyNotice } from '@/lib/family/notifications';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import { ActorPicture, useActorName, useBuyerText } from './actor';

/**
 * What the family has published or completed for this person, at the top of the family sheet. A row
 * that was on the screen is marked as read; one that came while the person reads the journal below
 * is not.
 */
export default function FamilyNotifications({ membership }: { membership: string }) {
  const t = useTranslations('family.notifications');
  const { notifications, readAt, failed, retry, markRead, marking } =
    useFamilyNotifications(membership);
  const rowsRef = useRef<HTMLUListElement>(null);
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());

  const shown = notifications?.map(({ id }) => id).join();
  useEffect(() => {
    if (!shown) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const ids = entries
          .filter(({ intersectionRatio }) => intersectionRatio >= 0.5)
          .map(({ target }) => (target as HTMLElement).dataset.notification!);
        if (ids.length > 0) setSeen((before) => new Set([...before, ...ids]));
      },
      { threshold: 0.5 }
    );
    // The picture and not the row: with large text a row may be higher than the sheet.
    for (const node of rowsRef.current?.querySelectorAll('[data-notification]') ?? []) {
      observer.observe(node);
    }
    return () => observer.disconnect();
  }, [shown]);

  // A marking that failed is tried again with the next answer; until then the rows stay as they are.
  const unreadIds = (notifications ?? [])
    .filter(({ id, unread }) => unread && seen.has(id))
    .map(({ id }) => id);
  const latest = useRef({ unreadIds, marking });
  latest.current = { unreadIds, marking };
  const toMark = unreadIds.join();
  useEffect(() => {
    const { unreadIds: ids, marking: busy } = latest.current;
    if (ids.length > 0 && !busy) markRead(ids);
  }, [toMark, readAt, markRead]);

  if (failed) return <LoadFailed onRetry={retry} />;
  if (!notifications?.length) return null;
  return (
    <section aria-labelledby="family-notifications">
      <h3 id="family-notifications" className="mb-1 font-heading text-[1.0625rem] font-bold">
        {t('title')}
      </h3>
      <ul ref={rowsRef} className="divide-y divide-border">
        {notifications.map((notice) => (
          <NoticeRow key={notice.id} notice={notice} />
        ))}
      </ul>
    </section>
  );
}

function NoticeRow({ notice }: { notice: FamilyNotice }) {
  const t = useTranslations('family.journal');
  const tLists = useTranslations('family.lists');
  const format = useFormatter();
  const actorName = useActorName();
  const buyerText = useBuyerText();
  const { event, at, list, actor, assignee, bought, buyers } = notice;
  const details = [
    t('list', { name: list.name }),
    assignee && buyerText(assignee),
    bought && tLists('progress', { bought: bought.count, total: bought.total }),
    ...buyers.map((buyer) => `${buyer.me ? t('you') : actorName(buyer)}: ${buyer.count}`),
  ].filter((detail): detail is string => Boolean(detail));
  return (
    <li>
      <Link
        href={`${FAMILY_LISTS_PATH}/${list.id}`}
        className="flex min-h-14 items-center gap-[12px] rounded-xl py-[13px] transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      >
        <span data-notification={notice.id} className="shrink-0">
          <ActorPicture actor={actor} />
        </span>
        <span className="min-w-0 flex-1 leading-snug">
          <b className="block hyphens-none">{t(`other.${event}`, { name: actorName(actor) })}</b>
          <small className="block text-[0.875rem] text-muted-foreground">
            {details.map((detail) => `${detail} · `)}
            <time dateTime={new Date(at).toISOString()}>
              {format.dateTime(new Date(at), {
                day: 'numeric',
                month: 'long',
                hour: 'numeric',
                minute: '2-digit',
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              })}
            </time>
          </small>
        </span>
        <ChevronRight size={19} className="shrink-0 text-slate-500" aria-hidden="true" />
      </Link>
    </li>
  );
}
