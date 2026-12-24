import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { FamilyError } from './errors';

// The rules of membership, visibility and lock order of the family lists (AGE-2097), in one place.
//
// Every write takes its locks in this order: the rows of `users` it concerns, sorted by id, then
// the row of the family. What it decides on is read by statements that start after both locks, so a
// departure that committed during the wait is seen. A departure and an account deletion take the
// same two locks, so neither can pass between a check and its write.

export type Tx = Prisma.TransactionClient;

/**
 * A membership as the browser names it. A person who leaves and joins again gets another one, so an
 * answer or a request of the former membership never belongs to the present one.
 */
export function membershipKey(familyId: string, joinedAt: Date): string {
  return `${familyId}:${joinedAt.getTime()}`;
}

/** Who asks: the user of the session, and the membership the page was opened with, when it says so. */
export type FamilyCaller = { userId: string; membership?: string | null };

/** Whether a request belongs to this membership; one that names none is about the present one. */
export function isSameMembership({ membership }: FamilyCaller, seen: Membership): boolean {
  return membership == null || membership === membershipKey(seen.familyId, seen.joinedAt);
}

const DEADLOCK_ATTEMPTS = 3;

// PostgreSQL ends one of two waiting transactions with 40P01; nothing of it was written.
function isDeadlock(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2034') return true;
  return error.code === 'P2010' && /40P01|deadlock detected/.test(JSON.stringify(error.meta ?? {}));
}

/**
 * Repeats a transaction that PostgreSQL ended as one side of a deadlock, a bounded number of times.
 * `run` contains database statements and nothing else: no mail, upload or AI call is repeated.
 */
export async function retryDeadlock<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= DEADLOCK_ATTEMPTS || !isDeadlock(error)) throw error;
    }
  }
}

/**
 * One family write in one transaction. READ COMMITTED is named because every check relies on a new
 * snapshot per statement.
 */
export async function familyTransaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  return retryDeadlock(() => prisma.$transaction(run, { isolationLevel: 'ReadCommitted' }));
}

/** Locks the people a write concerns, always in the order of their ids. Missing ids are skipped. */
export async function lockPeople(
  tx: Tx,
  userIds: string[]
): Promise<Map<string, { id: string; isGuest: boolean }>> {
  const rows = await tx.$queryRaw<{ id: string; isGuest: boolean }[]>`
    SELECT id, "isGuest" FROM users WHERE id = ANY(${userIds}::text[]) ORDER BY id FOR UPDATE`;
  return new Map(rows.map((row) => [row.id, row]));
}

export type Membership = { familyId: string; joinedAt: Date };

export async function membershipOf(
  db: Pick<Tx, 'familyMember'>,
  userId: string
): Promise<Membership | null> {
  return db.familyMember.findUnique({
    where: { userId },
    select: { familyId: true, joinedAt: true },
  });
}

export type FamilyAccess = {
  userId: string;
  familyId: string;
  familyName: string;
  joinedAt: Date;
  /** In the order in which they become the organizer; the first one is it. */
  members: { userId: string; joinedAt: Date }[];
  isOrganizer: boolean;
};

/**
 * Locks the family of a person whose `users` row is already locked, then reads the membership again.
 * Null: the person is in no family now.
 */
export async function lockFamilyOf(tx: Tx, userId: string): Promise<FamilyAccess | null> {
  const before = await membershipOf(tx, userId);
  if (!before) return null;
  const [family] = await tx.$queryRaw<{ id: string; name: string }[]>`
    SELECT id, name FROM families WHERE id = ${before.familyId} FOR UPDATE`;
  if (!family) return null;
  // A new statement after the wait: the one above may have waited for a departure.
  const members = await tx.familyMember.findMany({
    where: { familyId: family.id },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
    select: { userId: true, joinedAt: true },
  });
  const own = members.find((member) => member.userId === userId);
  if (!own) return null;
  return {
    userId,
    familyId: family.id,
    familyName: family.name,
    joinedAt: own.joinedAt,
    members,
    isOrganizer: members[0].userId === userId,
  };
}

/**
 * The start of every write of a member: both locks, then the check. `alsoLock` names the other
 * person a write concerns. A page of a former membership is refused like a stranger.
 */
export async function requireFamily(
  tx: Tx,
  caller: FamilyCaller,
  alsoLock: string[] = []
): Promise<FamilyAccess> {
  await lockPeople(tx, [caller.userId, ...alsoLock]);
  const access = await lockFamilyOf(tx, caller.userId);
  if (!access || !isSameMembership(caller, access)) throw new FamilyError('FAMILY_NOT_FOUND');
  return access;
}

/**
 * Lists a member may see: every published one of the family, and the own drafts. A condition on
 * `family_lists` with the alias `l`; the caller has already limited it to the family of the member.
 */
export function visibleFamilyListSql(userId: string): Prisma.Sql {
  return Prisma.sql`(l."publishedAt" IS NOT NULL OR l."authorId" = ${userId})`;
}

export type LockedList = {
  id: string;
  name: string;
  authorId: string | null;
  publishedAt: Date | null;
  completedAt: Date | null;
};

/** The list a write is about, read after the locks and by the same rule as every read. */
export async function requireList(
  tx: Tx,
  access: FamilyAccess,
  listId: string
): Promise<LockedList> {
  const [list] = await tx.$queryRaw<LockedList[]>`
    SELECT l.id, l.name, l."authorId", l."publishedAt", l."completedAt" FROM family_lists l
    WHERE l.id = ${listId} AND l."familyId" = ${access.familyId}
      AND ${visibleFamilyListSql(access.userId)}
    FOR UPDATE`;
  if (!list) throw new FamilyError('FAMILY_NOT_FOUND');
  return list;
}

/**
 * Products a family list accepts and shows: the shared catalogue and the products of this family,
 * never a private product of a member, the own one included. A condition on `products` with the
 * alias `p`.
 */
export function familyProductSql(familyId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(p."isGlobal" = true OR p."familyId" = ${familyId})`;
}
