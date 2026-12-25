import { Prisma } from '@prisma/client';
import type { LocalizedName } from '@/lib/catalog-name';
import { prisma } from '@/lib/prisma';
import { isSameMembership, type FamilyCaller } from './access';
import type { FamilyEventType } from './events';
import { actorSql, ms, nobody, type FamilyActor } from './people';

// The journal (AGE-2097, FR-9) shows what the actions and the trigger have recorded. It writes
// nothing, and its answer is a projection: a field that is not named here does not leave the server.

export const FAMILY_JOURNAL_PAGE = 30;

type Shown = {
  /** Whether the event names who acted. */
  actor: boolean;
  /** What it cannot be told without. */
  needs?: 'product' | 'subject';
};
/**
 * Every event the journal can tell. `member_account_deleted` names nobody: the one who acted may be
 * an administrator of the site, whom the family does not know, and the account itself is gone.
 */
const SHOWN = {
  family_created: { actor: true },
  member_joined: { actor: true },
  member_left: { actor: false, needs: 'subject' },
  member_removed: { actor: true, needs: 'subject' },
  member_account_deleted: { actor: false },
  list_published: { actor: true },
  list_completed: { actor: true },
  list_deleted: { actor: true },
  item_added: { actor: true, needs: 'product' },
  item_removed: { actor: true, needs: 'product' },
  item_bought: { actor: true, needs: 'product' },
  item_unmarked: { actor: true, needs: 'product' },
  product_deleted: { actor: true, needs: 'product' },
} as const satisfies Record<
  FamilyEventType | 'member_left' | 'member_removed' | 'member_account_deleted',
  Shown
>;

export type FamilyJournalType = keyof typeof SHOWN;
type JournalPerson = FamilyActor & { me: boolean };

export type FamilyJournalEntry = {
  id: string;
  /** `unknown`: written by another version of the application; only its time is told. */
  type: FamilyJournalType | 'unknown';
  /** Milliseconds. */
  at: number;
  /** Null: the journal does not say who acted. An account that is gone has an `id` of null. */
  actor: JournalPerson | null;
  /** Who left or was removed. */
  subject: JournalPerson | null;
  listName: string | null;
  /** The names as they were when it happened. */
  product: LocalizedName | null;
  /** For a completed list. */
  bought: { count: number; total: number } | null;
};
export type FamilyJournalPage = {
  entries: FamilyJournalEntry[];
  /** Names the place where the older ones begin; null when there are none. */
  older: string | null;
};

type EventRow = {
  id: string;
  type: string;
  at: number;
  actor: FamilyActor | null;
  subject: FamilyActor | null;
  listName: string | null;
  productName: string | null;
  productNameEn: string | null;
  productNameEs: string | null;
  count: unknown;
  total: unknown;
};

/** The last event of a page. Its time and id place it among events of the same millisecond too. */
export type JournalPlace = { at: number; id: string };

const placeOf = ({ at, id }: JournalPlace) => `${at}_${id}`;

/** Null: not a place this server gives out. */
export function parseJournalPlace(value: string): JournalPlace | null {
  const [, at, id] = /^(\d{1,13})_([\w-]{1,64})$/.exec(value) ?? [];
  return id ? { at: Number(at), id } : null;
}

const typesWith = (test: (shown: Shown) => boolean) =>
  Prisma.sql`ARRAY[${Prisma.join(
    Object.entries(SHOWN)
      .filter(([, shown]) => test(shown))
      .map(([type]) => type)
  )}]::text[]`;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value);

function entryOf(row: EventRow, userId: string): FamilyJournalEntry {
  const known = Object.hasOwn(SHOWN, row.type) ? (row.type as FamilyJournalType) : null;
  const shown: Shown | null = known && SHOWN[known];
  const tellable = shown && (shown.needs !== 'product' || row.productName !== null);
  if (!known || !tellable) {
    return {
      id: row.id,
      type: 'unknown',
      at: row.at,
      actor: null,
      subject: null,
      listName: null,
      product: null,
      bought: null,
    };
  }
  const person = (found: FamilyActor | null): JournalPerson => ({
    ...(found ?? nobody),
    me: found?.id === userId,
  });
  const { count, total } = row;
  return {
    id: row.id,
    type: known,
    at: row.at,
    actor: shown.actor ? person(row.actor) : null,
    subject: shown.needs === 'subject' ? person(row.subject) : null,
    listName: row.listName,
    product:
      shown.needs === 'product'
        ? { name: row.productName!, nameEn: row.productNameEn, nameEs: row.productNameEs }
        : null,
    bought:
      known === 'list_completed' && isCount(count) && isCount(total) ? { count, total } : null,
  };
}

/**
 * One page of the journal, the newest first; null for a person without this membership. The
 * membership, the people and the events are one statement, as in every read of the family.
 *
 * The time and the id of an event never change, so what is written between two pages moves no event
 * from one page to the other.
 */
export async function readFamilyJournal(
  caller: FamilyCaller,
  before: JournalPlace | null
): Promise<FamilyJournalPage | null> {
  const { userId } = caller;
  // The column holds UTC without a zone; a parameter with a zone would be moved to the session's.
  const older = before
    ? Prisma.sql`AND (e."createdAt", e.id) <
        (${new Date(before.at).toISOString().slice(0, -1)}::timestamp(3), ${before.id})`
    : Prisma.empty;
  const [row] = await prisma.$queryRaw<
    { familyId: string; joinedAt: Date; events: EventRow[] | null }[]
  >`
    SELECT me."familyId", me."joinedAt", (
      SELECT json_agg(json_build_object(
          'id', s.id, 'type', s.type, 'at', ${ms(Prisma.sql`s."createdAt"`)},
          'actor', CASE WHEN s.type = ANY(${typesWith(({ actor }) => actor)})
            THEN ${actorSql(Prisma.sql`s."actorId"`)} END,
          'subject', CASE WHEN s.type = ANY(${typesWith(({ needs }) => needs === 'subject')})
            THEN ${actorSql(Prisma.sql`s."subjectId"`)} END,
          'listName', s."listName", 'productName', s."productName",
          'productNameEn', s."productNameEn", 'productNameEs', s."productNameEs",
          'count', s.data->'bought', 'total', s.data->'total'
        ) ORDER BY s."createdAt" DESC, s.id DESC)
      FROM (SELECT e.* FROM family_events e WHERE e."familyId" = me."familyId" ${older}
            ORDER BY e."createdAt" DESC, e.id DESC LIMIT ${FAMILY_JOURNAL_PAGE + 1}) s
    ) AS events
    FROM family_members me WHERE me."userId" = ${userId}`;
  if (!row || !isSameMembership(caller, row)) return null;
  const events = row.events ?? [];
  const shown = events.slice(0, FAMILY_JOURNAL_PAGE);
  return {
    entries: shown.map((event) => entryOf(event, userId)),
    older: events.length > shown.length ? placeOf(shown[shown.length - 1]) : null,
  };
}
