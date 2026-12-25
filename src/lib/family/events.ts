import type { Prisma } from '@prisma/client';
import type { FamilyAccess, Tx } from './access';

/**
 * What the journal records (FR-8b). The departures (`member_left`, `member_removed` and
 * `member_account_deleted`) are written by the database trigger only.
 */
export type FamilyEventType =
  | 'family_created'
  | 'member_joined'
  | 'list_published'
  | 'list_completed'
  | 'list_deleted'
  | 'item_added'
  | 'item_removed'
  | 'item_bought'
  | 'item_unmarked'
  | 'product_deleted';

type Named = {
  productName: string;
  productNameEn: string | null;
  productNameEs: string | null;
};

type FamilyEventInput = {
  type: FamilyEventType;
  list?: { id: string | null; name: string };
  item?: Named;
  data?: Prisma.InputJsonValue;
};

/**
 * Writes events in the transaction of their action, so a rolled back action leaves none. The journal
 * keeps ids of people and never their names.
 */
export async function recordFamilyEvents(
  tx: Tx,
  { familyId, userId }: Pick<FamilyAccess, 'familyId' | 'userId'>,
  events: FamilyEventInput[]
) {
  if (events.length === 0) return;
  const now = Date.now();
  await tx.familyEvent.createMany({
    data: events.map(({ type, list, item, data }, index) => ({
      familyId,
      actorId: userId,
      type,
      listId: list?.id ?? null,
      listName: list?.name ?? null,
      productName: item?.productName ?? null,
      productNameEn: item?.productNameEn ?? null,
      productNameEs: item?.productNameEs ?? null,
      ...(data !== undefined && { data }),
      // Events of one action keep their order.
      createdAt: new Date(now + index),
    })),
  });
}
