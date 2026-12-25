import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import {
  familyTransaction,
  isSameMembership,
  requireFamily,
  visibleFamilyListSql,
  type FamilyAccess,
  type FamilyCaller,
  type Tx,
} from './access';
import { actorSql, ms, nobody, seenBy, type FamilyActor, type SeenPerson } from './people';

// Notifications inside the app (AGE-2097, FR-13). Exactly two events make one: a list is published,
// and a list is completed. The rows are written by those actions only; nothing is made later from
// the state of a list, so a list published by an older version has none for that. A row holds ids
// and numbers and never the name of a person.

const NOTIFYING = ['list_published', 'list_completed'] as const;
export type FamilyNotificationEvent = (typeof NOTIFYING)[number];

/** The most one answer has, and the most one request may mark. */
export const FAMILY_NOTIFICATIONS_SHOWN = 20;

/** What a completed list came to: in its event and in its notifications. */
export type ListResult = {
  total: number;
  bought: number;
  buyers: { userId: string | null; count: number }[];
};

/**
 * Tells these people about the action, in its transaction and under its lock of the family.
 * `access.members` was read after that lock, so whoever left before it gets nothing. The person
 * who acts is never told. The unique key of the table is the last guard against a second row.
 */
export async function notifyFamily(
  tx: Tx,
  { userId: actorId, members }: Pick<FamilyAccess, 'userId' | 'members'>,
  {
    event,
    listId,
    to,
    data,
  }: {
    event: FamilyNotificationEvent;
    listId: string;
    /** May name one person twice, nobody, or somebody who is no member any more. */
    to: (string | null)[];
    data?: ListResult;
  }
): Promise<void> {
  const recipients = members.filter(({ userId }) => userId !== actorId && to.includes(userId));
  if (recipients.length === 0) return;
  await tx.familyNotification.createMany({
    data: recipients.map(({ userId: recipientId }) => ({
      recipientId,
      actorId,
      listId,
      event,
      ...(data && { data }),
    })),
    skipDuplicates: true,
  });
}

export type FamilyNotice = {
  id: string;
  event: FamilyNotificationEvent;
  /** Milliseconds. */
  at: number;
  unread: boolean;
  list: { id: string; name: string };
  actor: FamilyActor;
  /** For a published list: the chosen buyer; null when it is for the whole family. */
  assignee: SeenPerson | null;
  /** For a completed list. */
  bought: { count: number; total: number } | null;
  /** For a completed list: who bought how many, most first. */
  buyers: (SeenPerson & { count: number })[];
};
export type FamilyNotices = {
  notifications: FamilyNotice[];
  /** All that were not read, also those beyond the ones shown. */
  unread: number;
};

type NoticeRow = {
  id: string;
  event: FamilyNotificationEvent;
  at: number;
  unread: boolean;
  listId: string;
  listName: string;
  actor: FamilyActor | null;
  assignee: FamilyActor | null;
  count: unknown;
  total: unknown;
  buyers: { person: FamilyActor | null; count: unknown }[] | null;
};

const isCount = (value: unknown): value is number => Number.isSafeInteger(value);

function noticeOf(row: NoticeRow, userId: string): FamilyNotice {
  const { count, total } = row;
  const seen = seenBy(userId);
  return {
    id: row.id,
    event: row.event,
    at: row.at,
    unread: row.unread,
    list: { id: row.listId, name: row.listName },
    actor: row.actor ?? nobody,
    assignee: row.assignee && seen(row.assignee),
    bought: isCount(count) && isCount(total) ? { count, total } : null,
    buyers: (row.buyers ?? [])
      .flatMap(({ person, count }) => (isCount(count) ? [{ ...seen(person), count }] : []))
      .sort((a, b) => b.count - a.count),
  };
}

/** The rows of this person that a read may show; `me`, `n` and `l` are in the statement around it. */
const ownNoticesSql = (userId: string) => Prisma.sql`
  FROM family_notifications n
  JOIN family_lists l ON l.id = n."listId" AND l."familyId" = me."familyId"
    AND ${visibleFamilyListSql(userId)}
  WHERE n."recipientId" = me."userId" AND n.event = ANY(${[...NOTIFYING]}::text[])`;

/**
 * The notifications of the caller, null for a person without this membership. One statement, as in
 * every read of the family.
 *
 * It has those that were not read, and for a day those that were: a person who opened one list
 * comes back to the others, and the members do not sink under old news. The unread come first, then
 * the newest, in the choice and in the answer alike. The journal keeps it all.
 */
export async function readFamilyNotifications(caller: FamilyCaller): Promise<FamilyNotices | null> {
  const { userId } = caller;
  const [row] = await prisma.$queryRaw<
    { familyId: string; joinedAt: Date; unread: number; notices: NoticeRow[] | null }[]
  >`
    SELECT me."familyId", me."joinedAt",
      (SELECT count(*)::int ${ownNoticesSql(userId)} AND n."readAt" IS NULL) AS unread,
      (SELECT json_agg(json_build_object(
          'id', s.id, 'event', s.event, 'at', ${ms(Prisma.sql`s."createdAt"`)},
          'unread', s."readAt" IS NULL, 'listId', s."listId", 'listName', s."listName",
          'actor', ${actorSql(Prisma.sql`s."actorId"`)},
          'assignee', CASE WHEN s.event = 'list_published'
            THEN ${actorSql(Prisma.sql`s."assigneeId"`)} END,
          'count', s.data->'bought', 'total', s.data->'total',
          'buyers', (
            SELECT json_agg(json_build_object(
              'person', ${actorSql(Prisma.sql`b.value->>'userId'`)}, 'count', b.value->'count'
            ) ORDER BY b.ordinality)
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.data->'buyers') = 'array'
              THEN s.data->'buyers' ELSE '[]'::jsonb END) WITH ORDINALITY b)
        ) ORDER BY s."readAt" IS NULL DESC, s."createdAt" DESC, s.id DESC)
       FROM (SELECT n.*, l.name AS "listName", l."assigneeId" ${ownNoticesSql(userId)}
               AND (n."readAt" IS NULL
                 OR n."readAt" > (now() AT TIME ZONE 'UTC') - interval '1 day')
             ORDER BY n."readAt" IS NULL DESC, n."createdAt" DESC, n.id DESC
             LIMIT ${FAMILY_NOTIFICATIONS_SHOWN}) s
      ) AS notices
    FROM family_members me WHERE me."userId" = ${userId}`;
  if (!row || !isSameMembership(caller, row)) return null;
  return {
    notifications: (row.notices ?? []).map((notice) => noticeOf(notice, userId)),
    unread: row.unread,
  };
}

/**
 * Marks those the person has seen. An id of somebody else, of a former membership or of nothing is
 * passed over in silence, so the answer says nothing about it. The first time of reading stays.
 */
export async function markFamilyNotificationsRead(
  caller: FamilyCaller,
  ids: string[]
): Promise<void> {
  await familyTransaction(async (tx) => {
    const { userId, familyId } = await requireFamily(tx, caller);
    await tx.$executeRaw`
      UPDATE family_notifications n SET "readAt" = clock_timestamp() AT TIME ZONE 'UTC'
      FROM family_members me
      WHERE me."userId" = ${userId} AND me."familyId" = ${familyId}
        AND n."recipientId" = me."userId" AND n.id = ANY(${ids}::text[]) AND n."readAt" IS NULL`;
  });
}
