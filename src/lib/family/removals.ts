import { Prisma } from '@prisma/client';
import type { Tx } from './access';

// The marks of allowed deletions (`family_removals`, addendum of AGE-2097 on family removals). When
// a family ends, its journal goes with it, so the backup could not tell a lawful end from a loss.
// A mark says how many rows of which table an action removes; it outlives the family. It holds no
// name, no title and no id of a person, a list or a product.
//
// Every code that deletes rows of a family calls `recordFamilyRemoval` first, in the same
// transaction (`removals-source.test.ts` looks for that). Nothing changes or deletes a mark.

/** What the action is about to delete. The rest, the trigger and the cascades, follows from it. */
export type FamilyRemoval =
  | {
      reason: 'left' | 'removed' | 'account_deleted';
      /** The person whose membership ends. */
      userId: string;
      /** This is the last member: the trigger deletes the family with everything it has. */
      endsFamily: boolean;
    }
  | { reason: 'list_deleted'; listId: string }
  | { reason: 'item_removed'; itemId: string }
  | { reason: 'product_deleted'; productId: string };

const all = Prisma.sql`true`;
const none = Prisma.sql`false`;

type Removed = {
  members: Prisma.Sql;
  lists: Prisma.Sql;
  items: Prisma.Sql;
  products: Prisma.Sql;
  family: boolean;
};

// The rows named by the action itself, as conditions on `m`, `l`, `i` and `p`.
function removedBy(removal: FamilyRemoval): Removed {
  switch (removal.reason) {
    case 'list_deleted':
      return {
        members: none,
        lists: Prisma.sql`l.id = ${removal.listId}`,
        items: none,
        products: none,
        family: false,
      };
    case 'item_removed':
      return {
        members: none,
        lists: none,
        items: Prisma.sql`i.id = ${removal.itemId}`,
        products: none,
        family: false,
      };
    // The items of the lists stay, with their stored names.
    case 'product_deleted':
      return {
        members: none,
        lists: none,
        items: none,
        products: Prisma.sql`p.id = ${removal.productId}`,
        family: false,
      };
    default:
      if (removal.endsFamily) {
        return { members: all, lists: all, items: all, products: all, family: true };
      }
      return {
        members: Prisma.sql`m."userId" = ${removal.userId}`,
        // The same drafts that `handle_family_departure` deletes.
        lists: Prisma.sql`(l."authorId" = ${removal.userId} AND l."publishedAt" IS NULL)`,
        items: none,
        products: none,
        family: false,
      };
  }
}

/**
 * Writes the mark of one deletion, before it. The caller holds the lock of the family and has made
 * every check, so the numbers are those of the rows that go, and the next `number` is free. Each
 * row is counted once, whatever number of ways lead to it. A row that the action itself writes, such
 * as the event of the departure, does not exist yet and is not counted.
 */
export async function recordFamilyRemoval(
  tx: Tx,
  familyId: string,
  removal: FamilyRemoval
): Promise<void> {
  const { members, lists, items, products, family } = removedBy(removal);
  await tx.$executeRaw`
    WITH gone_members AS (
      SELECT m."userId" FROM family_members m WHERE m."familyId" = ${familyId} AND ${members}
    ), family_list_ids AS (
      SELECT l.id, ${lists} AS gone FROM family_lists l WHERE l."familyId" = ${familyId}
    )
    INSERT INTO family_removals (id, "familyId", number, reason, "familyEnded",
      members, lists, items, events, notifications, products, "createdAt")
    SELECT gen_random_uuid()::text, ${familyId},
      (SELECT coalesce(max(r.number), 0) + 1 FROM family_removals r WHERE r."familyId" = ${familyId}),
      ${removal.reason}, ${family},
      (SELECT count(*) FROM gone_members),
      (SELECT count(*) FROM family_list_ids WHERE gone),
      (SELECT count(*) FROM family_items i JOIN family_list_ids l ON l.id = i."listId"
       WHERE l.gone OR ${items}),
      (SELECT count(*) FROM family_events e WHERE e."familyId" = ${familyId} AND ${family}),
      (SELECT count(*) FROM family_notifications n JOIN family_list_ids l ON l.id = n."listId"
       WHERE l.gone OR n."recipientId" IN (SELECT "userId" FROM gone_members)),
      (SELECT count(*) FROM products p WHERE p."familyId" = ${familyId} AND ${products}),
      clock_timestamp() AT TIME ZONE 'UTC'`;
}
