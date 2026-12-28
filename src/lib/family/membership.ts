import { createHash, randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { adminOwnerRefusal } from '@/lib/admin-owner';
import { forgetPersonalPictures } from '@/lib/personal-picture-rows';
import { prisma } from '@/lib/prisma';
import {
  familyTransaction,
  isSameMembership,
  lockFamilyOf,
  lockPeople,
  membershipKey,
  membershipOf,
  requireFamily,
  type FamilyAccess,
  type FamilyCaller,
  type Membership,
  type Tx,
} from './access';
import { FamilyConsentError, FamilyError, type FamilyConsequences } from './errors';
import { recordFamilyEvents } from './events';
import { actorSql, type FamilyActor } from './people';
import { FAMILY_NAME_MAX_LENGTH } from './protocol';
import { recordFamilyRemoval } from './removals';

export const INVITATION_HOURS = 24;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type FamilyPerson = FamilyActor & { id: string };

export type FamilyView = {
  id: string;
  name: string;
  membership: string;
  /** In order of joining; the first one is the organizer. No email of anybody. */
  members: (FamilyPerson & { me: boolean; organizer: boolean })[];
  /** Milliseconds; only the organizer learns whether an invitation is open. */
  invitationUntil: number | null;
};

/** The family of a person, or null. One statement: the membership is part of the read. */
export async function readFamily(userId: string): Promise<FamilyView | null> {
  const [row] = await prisma.$queryRaw<
    {
      id: string;
      name: string;
      joinedAt: Date;
      openUntil: Date | null;
      members: FamilyPerson[];
    }[]
  >`
    SELECT f.id, f.name, me."joinedAt",
      CASE WHEN f."inviteUntil" > (now() AT TIME ZONE 'UTC') THEN f."inviteUntil" END AS "openUntil",
      (SELECT json_agg(${actorSql(Prisma.sql`m."userId"`)} ORDER BY m."joinedAt", m."userId")
       FROM family_members m WHERE m."familyId" = f.id) AS members
    FROM family_members me JOIN families f ON f.id = me."familyId"
    WHERE me."userId" = ${userId}`;
  if (!row) return null;
  const organizerId = row.members[0].id;
  return {
    id: row.id,
    name: row.name,
    membership: membershipKey(row.id, row.joinedAt),
    members: row.members.map(({ id, name, image }) => ({
      id,
      name,
      image,
      me: id === userId,
      organizer: id === organizerId,
    })),
    invitationUntil: organizerId === userId ? (row.openUntil?.getTime() ?? null) : null,
  };
}

/**
 * For data that is not read by a statement of its own membership, like a search or an answer of the
 * AI: called after that read, so a person who left while it waited gets nothing. A key names one
 * joining, so the membership it finds also held when the data was read.
 */
export async function requirePresentMembership(caller: FamilyCaller): Promise<Membership> {
  const membership = await membershipOf(prisma, caller.userId);
  if (!membership || !isSameMembership(caller, membership)) {
    throw new FamilyError('FAMILY_NOT_FOUND');
  }
  return membership;
}

// ---------------------------------------------------------------------------
// Creating, inviting, joining
// ---------------------------------------------------------------------------

/** 1 to 60 characters after trimming; null for anything else, also for control characters. */
export function parseFamilyName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > FAMILY_NAME_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    return null;
  }
  return name;
}

// The person who starts or joins a family: the row is locked, so a deletion of the account either
// waits and then asks about this family, or has already removed the row.
async function requireNewcomer(tx: Tx, userId: string) {
  const person = (await lockPeople(tx, [userId])).get(userId);
  if (!person) throw new FamilyError('FAMILY_NOT_FOUND');
  if (person.isGuest) throw new FamilyError('GUEST_ACCOUNT');
  if (await membershipOf(tx, userId)) throw new FamilyError('ALREADY_MEMBER');
}

// The time of the database after the lock, not of the server: the order of members decides who the
// organizer is.
async function addMember(tx: Tx, familyId: string, userId: string) {
  await tx.$executeRaw`
    INSERT INTO family_members ("userId", "familyId", "joinedAt")
    VALUES (${userId}, ${familyId}, clock_timestamp() AT TIME ZONE 'UTC')`;
}

export async function createFamily(userId: string, name: string): Promise<void> {
  await familyTransaction(async (tx) => {
    await requireNewcomer(tx, userId);
    const { id: familyId } = await tx.family.create({ data: { name }, select: { id: true } });
    await addMember(tx, familyId, userId);
    await recordFamilyEvents(tx, { familyId, userId }, [{ type: 'family_created' }]);
  });
}

function requireOrganizer(access: FamilyAccess) {
  if (!access.isOrganizer) throw new FamilyError('ORGANIZER_ONLY');
}

/** A new invitation; it replaces the open one. The token leaves the server once and is not stored. */
export async function createInvitation(
  caller: FamilyCaller
): Promise<{ token: string; until: number }> {
  const token = randomBytes(32).toString('base64url');
  const until = await familyTransaction(async (tx) => {
    const access = await requireFamily(tx, caller);
    requireOrganizer(access);
    const [row] = await tx.$queryRaw<{ inviteUntil: Date }[]>`
      UPDATE families SET "inviteHash" = ${digest(token)}, revision = revision + 1,
        "inviteUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${INVITATION_HOURS}::int)
      WHERE id = ${access.familyId} RETURNING "inviteUntil"`;
    return row.inviteUntil.getTime();
  });
  return { token, until };
}

export async function revokeInvitation(caller: FamilyCaller): Promise<void> {
  await familyTransaction(async (tx) => {
    const access = await requireFamily(tx, caller);
    requireOrganizer(access);
    await tx.family.update({
      where: { id: access.familyId },
      data: { inviteHash: null, inviteUntil: null, revision: { increment: 1 } },
    });
  });
}

export async function joinFamily(userId: string, token: unknown): Promise<void> {
  const inviteHash = digest(typeof token === 'string' ? token : '');
  await familyTransaction(async (tx) => {
    await requireNewcomer(tx, userId);
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM families WHERE "inviteHash" = ${inviteHash} FOR UPDATE`;
    // A new statement after the wait for the row. The one above judges the row again only when the
    // holder of the lock changed it, and time passes without a change.
    const [family] = locked
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM families
          WHERE id = ${locked.id} AND "inviteHash" = ${inviteHash}
            AND "inviteUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`
      : [];
    if (!family) throw new FamilyError('INVITATION_INVALID');
    await tx.family.update({
      where: { id: family.id },
      data: { inviteHash: null, inviteUntil: null, revision: { increment: 1 } },
    });
    await addMember(tx, family.id, userId);
    await recordFamilyEvents(tx, { familyId: family.id, userId }, [{ type: 'member_joined' }]);
  });
}

// ---------------------------------------------------------------------------
// Departures
// ---------------------------------------------------------------------------

type DepartureAction = 'leave' | 'remove' | 'delete_account' | 'delete_user';
const DEPARTURE_REASON = {
  leave: 'left',
  remove: 'removed',
  delete_account: 'account_deleted',
  delete_user: 'account_deleted',
} as const satisfies Record<DepartureAction, string>;

// What a person agrees to: this action, for this person, in this family since this moment, with or
// without the end of the family. It is a digest, so a platform administrator receives no id of a
// family; it proves nothing but that the same question was shown.
function consentTo(action: DepartureAction, access: FamilyAccess, endsFamily: boolean): string {
  const { userId, familyId, joinedAt } = access;
  return digest(
    JSON.stringify(['family-departure', action, userId, familyId, joinedAt.getTime(), endsFamily])
  );
}

/**
 * The only code that deletes a membership. The caller holds the locks of `access`. The database
 * trigger does everything that follows from a departure; it is told who acts and why, for this
 * transaction only. The mark for the backup is written here and not by the trigger.
 */
async function depart(
  tx: Tx,
  access: FamilyAccess,
  { action, actorId, consent }: { action: DepartureAction; actorId: string; consent: unknown }
) {
  const consequences: FamilyConsequences = { endsFamily: access.members.length === 1 };
  const expected = consentTo(action, access, consequences.endsFamily);
  if (consent !== expected) throw new FamilyConsentError(consequences, expected);

  await recordFamilyRemoval(tx, access.familyId, {
    reason: DEPARTURE_REASON[action],
    userId: access.userId,
    endsFamily: consequences.endsFamily,
  });
  await tx.$executeRaw`
    SELECT set_config('clickmoji.family_departure_actor', ${actorId}, true),
      set_config('clickmoji.family_departure_reason', ${DEPARTURE_REASON[action]}, true)`;
  await tx.familyMember.delete({ where: { userId: access.userId } });
}

export async function leaveFamily(caller: FamilyCaller, consent: unknown): Promise<void> {
  await familyTransaction(async (tx) => {
    const access = await requireFamily(tx, caller);
    await depart(tx, access, { action: 'leave', actorId: caller.userId, consent });
  });
}

export async function removeMember(
  caller: FamilyCaller,
  memberId: string,
  consent: unknown
): Promise<void> {
  await familyTransaction(async (tx) => {
    const access = await requireFamily(tx, caller, [memberId]);
    requireOrganizer(access);
    const member = access.members.find(({ userId }) => userId === memberId);
    if (!member) throw new FamilyError('FAMILY_NOT_FOUND');
    if (memberId === caller.userId) throw new FamilyError('INVALID_REQUEST');
    await depart(
      tx,
      { ...access, userId: memberId, joinedAt: member.joinedAt },
      { action: 'remove', actorId: caller.userId, consent }
    );
  });
}

/**
 * The family step of every deletion of an account, own or by an administrator (FR-5). The caller
 * has locked the `users` rows of the person and of the actor and deletes the user in the same
 * transaction, after this. It does not depend on the switch: nobody is locked in an account.
 *
 * Throws `FamilyConsentError` when the person is in a family and `consent` does not name exactly
 * that, or when it names a family the person is no longer in.
 */
export async function departForAccountDeletion(
  tx: Tx,
  {
    userId,
    ...departure
  }: {
    userId: string;
    actorId: string;
    action: 'delete_account' | 'delete_user';
    consent: unknown;
  }
): Promise<void> {
  const access = await lockFamilyOf(tx, userId);
  if (access) {
    await depart(tx, access, departure);
  } else if (departure.consent != null) {
    throw new FamilyConsentError(null, null);
  }
}

/**
 * The deletion of a user by a platform administrator: the procedure of FR-5 in one transaction.
 * A user without a family is deleted as before, and an unknown id is refused as before. False:
 * the actor stopped being an administrator while the request waited, and nothing was deleted.
 */
export async function deleteUserAsAdministrator({
  userId,
  actorId,
  consent,
}: {
  userId: string;
  actorId: string;
  consent: unknown;
}): Promise<boolean> {
  return familyTransaction(async (tx) => {
    await lockPeople(tx, [userId, actorId]);
    // The route has judged the actor before the wait for the locks.
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { role: true, isGuest: true },
    });
    if (actor?.role !== 'ADMIN' || actor.isGuest) return false;
    // The route names the reason; whoever else calls this cannot remove the owner either.
    if (adminOwnerRefusal(userId) === null) return false;
    await departForAccountDeletion(tx, { userId, actorId, action: 'delete_user', consent });
    // Its private products stay without an owner, for the rows of others.
    await forgetPersonalPictures(tx, [userId]);
    await tx.user.delete({ where: { id: userId } });
    return true;
  });
}
