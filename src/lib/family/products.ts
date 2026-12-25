import { prisma } from '@/lib/prisma';
import { offerPendingEmoji, readPendingEmojiScope } from '@/lib/services/pending-emoji';
import { savedPicture, type PictureTarget } from '@/lib/services/pending-emoji-request';
import { CREATED_PRODUCT, productFromDraft } from '@/lib/services/product-creation';
import type { CreationTarget } from '@/lib/services/product-creation-request';
import {
  familyTransaction,
  isSameMembership,
  membershipKey,
  requireFamily,
  requireList,
  visibleFamilyListSql,
  type FamilyAccess,
  type FamilyCaller,
  type Tx,
} from './access';
import { FamilyError } from './errors';
import { recordFamilyEvents } from './events';
import { requirePresentMembership } from './membership';
import { recordFamilyRemoval } from './removals';

// The products of a family (AGE-2097, FR-10): a row of `products` with `familyId`, not global, of
// no person and without variants. Any member makes one from a family list and any member deletes it.
//
// The database refuses every write of such a row outside `allowProductWrite`, and nothing else in
// the application names that setting.

/** Only after `requireFamily`: the membership is checked and the family is locked. */
async function allowProductWrite(tx: Tx, { familyId }: FamilyAccess) {
  await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${familyId}, true)`;
}

// Everything after the first read is about this membership and no other, also when the browser
// named none: who leaves and joins again does not go on with the former request.
const pinned = (userId: string, membership: { familyId: string; joinedAt: Date }) =>
  ({ userId, membership: membershipKey(membership.familyId, membership.joinedAt) }) as const;

/** The open list a product is made from. One statement: the membership is part of the read. */
async function requireOpenList(caller: FamilyCaller, listId: string) {
  const [row] = await prisma.$queryRaw<
    { familyId: string; joinedAt: Date; completedAt: Date | null }[]
  >`
    SELECT me."familyId", me."joinedAt", l."completedAt" FROM family_members me
    JOIN family_lists l ON l."familyId" = me."familyId" AND ${visibleFamilyListSql(caller.userId)}
    WHERE me."userId" = ${caller.userId} AND l.id = ${listId}`;
  if (!row || !isSameMembership(caller, row)) throw new FamilyError('FAMILY_NOT_FOUND');
  if (row.completedAt) throw new FamilyError('LIST_COMPLETED');
  return row;
}

/**
 * A product made from a family list. The family is that of the list; a request names no family. The
 * lock of the family serializes two members who create the same name: the second one gets the card
 * of the first. The journal says nothing here: adding the product to the list does.
 */
export async function familyProductTarget(
  asked: FamilyCaller,
  listId: string
): Promise<CreationTarget> {
  const membership = await requireOpenList(asked, listId);
  const caller = pinned(asked.userId, membership);
  return {
    scope: { familyId: membership.familyId },
    check: async () => void (await requireOpenList(caller, listId)),
    save: (draft, decideAgain) =>
      familyTransaction(async (tx) => {
        const access = await requireFamily(tx, caller);
        const list = await requireList(tx, access, listId);
        if (list.completedAt) throw new FamilyError('LIST_COMPLETED');
        const decision = await decideAgain(tx);
        if (decision.action !== 'create') return { decision };
        await allowProductWrite(tx, access);
        const product = await tx.product.create({
          data: { ...productFromDraft(draft), isGlobal: false, familyId: access.familyId },
          ...CREATED_PRODUCT,
        });
        return { product };
      }),
    // The product stays, but who left meanwhile is not shown it. Only the membership counts here: a
    // list completed since then does not make a refusal of a product that was made.
    offerPicture: async (productId) => {
      const offer = await offerPendingEmoji(
        caller.userId,
        [productId],
        undefined,
        caller.membership
      );
      await requirePresentMembership(caller);
      return offer;
    },
  };
}

/**
 * The picture of a new family product, made by its creator in the scope of that creation. Neither
 * the name nor the picture enters the shared library, whoever the creator is.
 */
export async function familyPictureTarget(asked: FamilyCaller): Promise<PictureTarget> {
  const membership = await requirePresentMembership(asked);
  const { familyId } = membership;
  const caller = pinned(asked.userId, membership);
  const waiting = (id: string) => ({ id, familyId, emojiPending: true, imageUrl: null });
  return {
    idsOf: (scope) => readPendingEmojiScope(scope, caller.userId, caller.membership),
    find: async (productId) =>
      (await prisma.product.findFirst({
        where: waiting(productId),
        select: { name: true, nameEn: true },
      })) ?? undefined,
    // One statement, so that the membership and the product are of the same moment.
    waits: async (productId) => {
      const [row] = await prisma.$queryRaw<
        { familyId: string; joinedAt: Date; waiting: boolean }[]
      >`
        SELECT me."familyId", me."joinedAt", p.id IS NOT NULL AS waiting FROM family_members me
        LEFT JOIN products p ON p.id = ${productId} AND p."familyId" = me."familyId"
          AND p."emojiPending" AND p."imageUrl" IS NULL
        WHERE me."userId" = ${caller.userId}`;
      if (!row || !isSameMembership(caller, row)) throw new FamilyError('FAMILY_NOT_FOUND');
      return row.waiting;
    },
    save: (productId, imageUrl) =>
      familyTransaction(async (tx) => {
        const access = await requireFamily(tx, caller);
        await allowProductWrite(tx, access);
        const { count } = await tx.product.updateMany({
          where: waiting(productId),
          data: savedPicture(imageUrl),
        });
        return count > 0;
      }),
    inLibrary: false,
  };
}

/**
 * Any member deletes a product of the family. The items of its lists stay with their stored names.
 * One refusal for an id that is gone, of another family, global or private: nothing is learned from
 * it. The stored picture stays for the reference guards of the storage.
 */
export async function deleteFamilyProduct(caller: FamilyCaller, productId: string): Promise<void> {
  await familyTransaction(async (tx) => {
    const access = await requireFamily(tx, caller);
    const { familyId } = access;
    const [product] = await tx.$queryRaw<{ name: string; nameEn: string; nameEs: string | null }[]>`
      SELECT p.name, p."nameEn", p."nameEs" FROM products p
      WHERE p.id = ${productId} AND p."familyId" = ${familyId} FOR UPDATE`;
    if (!product) throw new FamilyError('PRODUCT_NOT_FOUND');
    await recordFamilyRemoval(tx, familyId, { reason: 'product_deleted', productId });
    await recordFamilyEvents(tx, access, [
      {
        type: 'product_deleted',
        item: {
          productName: product.name,
          productNameEn: product.nameEn,
          productNameEs: product.nameEs,
        },
      },
    ]);
    await allowProductWrite(tx, access);
    await tx.product.delete({ where: { id: productId, familyId } });
  });
}
