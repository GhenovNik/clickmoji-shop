import { Prisma } from '@prisma/client';

/**
 * Somebody named in an answer of the family: a member, or the author, a buyer or an actor of old
 * rows. `name` null: a member without a name, or an account that is gone (`id` null as well).
 *
 * `image` is the picture of a present member of the same family, an own photo included: its path has
 * a token, and `readAvatarPhoto` serves it to present members only. For a former member it is null.
 */
export type FamilyActor = { id: string | null; name: string | null; image: string | null };

export const nobody: FamilyActor = { id: null, name: null, image: null };

/** The same for a reader who may be that person. */
export type SeenPerson = FamilyActor & { me: boolean };

export const seenBy =
  (userId: string) =>
  (found: FamilyActor | null): SeenPerson => ({ ...(found ?? nobody), me: found?.id === userId });

/**
 * The one rule of names and pictures for every answer of the family. The statement around it reads
 * the membership of the caller as `me`, so the rule holds for the moment of the read. SQL null when
 * there is no such account.
 */
export const actorSql = (column: Prisma.Sql) => Prisma.sql`(
  SELECT json_build_object('id', u.id, 'name', u.name, 'image',
    CASE WHEN EXISTS (SELECT FROM family_members am
                      WHERE am."userId" = u.id AND am."familyId" = me."familyId") THEN u.image END)
  FROM users u WHERE u.id = ${column})`;

/** A time of the database, which holds UTC, as milliseconds. */
export const ms = (column: Prisma.Sql) =>
  Prisma.sql`(extract(epoch FROM ${column}) * 1000)::float8`;
