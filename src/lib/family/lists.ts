import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import {
  familyProductsSql,
  SHARED_VARIANTS_SQL,
  visibleProductsSql,
  visibleVariantsSql,
} from '@/lib/product-visibility';
import {
  familyTransaction,
  isSameMembership,
  requireFamily,
  requireList,
  visibleFamilyListSql,
  type FamilyAccess,
  type FamilyCaller,
  type LockedList,
  type Tx,
} from './access';
import { FamilyError } from './errors';
import { recordFamilyEvents, type FamilyEventType } from './events';
import { notifyFamily, type ListResult } from './notifications';
import { actorSql, ms, nobody, seenBy, type FamilyActor, type SeenPerson } from './people';
import { isStorableText } from './text';
import { recordFamilyRemoval } from './removals';

export const FAMILY_ITEMS_PER_BATCH = 100;
export const FAMILY_NOTE_MAX_LENGTH = 1000;

// ---------------------------------------------------------------------------
// Reading. Every read is one statement that begins at the membership of the person: there is no
// moment between a check and the data in which the person could have left.
// ---------------------------------------------------------------------------

const organizerSql = Prisma.sql`(
  SELECT o."userId" FROM family_members o WHERE o."familyId" = me."familyId"
  ORDER BY o."joinedAt", o."userId" LIMIT 1)`;

export type FamilyListState = 'draft' | 'published' | 'completed';
export type FamilyListSummary = {
  id: string;
  name: string;
  state: FamilyListState;
  createdAt: number;
  completedAt: number | null;
  itemCount: number;
  boughtCount: number;
  author: FamilyActor;
  /** The buyer chosen when the list was published; null: the whole family. */
  assignee: SeenPerson | null;
  /** The author, and for a published list the organizer. */
  canDelete: boolean;
};

type SummaryRow = Omit<FamilyListSummary, 'state' | 'author' | 'assignee'> & {
  publishedAt: number | null;
  author: FamilyActor | null;
  assignee: FamilyActor | null;
};

const summarySql = (userId: string) => Prisma.sql`
  l.id, l.name, ${ms(Prisma.sql`l."createdAt"`)} AS "createdAt",
  ${ms(Prisma.sql`l."publishedAt"`)} AS "publishedAt",
  ${ms(Prisma.sql`l."completedAt"`)} AS "completedAt",
  (SELECT count(*)::int FROM family_items i WHERE i."listId" = l.id) AS "itemCount",
  (SELECT count(*)::int FROM family_items i WHERE i."listId" = l.id AND i."isPurchased") AS "boughtCount",
  ${actorSql(Prisma.sql`l."authorId"`)} AS author,
  ${actorSql(Prisma.sql`l."assigneeId"`)} AS assignee,
  (l."authorId" IS NOT DISTINCT FROM ${userId}
    OR (l."publishedAt" IS NOT NULL AND ${organizerSql} = ${userId})) AS "canDelete"`;

const summaryOf = (
  { publishedAt, author, assignee, ...row }: SummaryRow,
  userId: string
): FamilyListSummary => ({
  id: row.id,
  name: row.name,
  state: row.completedAt !== null ? 'completed' : publishedAt !== null ? 'published' : 'draft',
  createdAt: row.createdAt,
  completedAt: row.completedAt,
  itemCount: row.itemCount,
  boughtCount: row.boughtCount,
  author: author ?? nobody,
  assignee: assignee && seenBy(userId)(assignee),
  canDelete: row.canDelete,
});

type Seen = { familyId: string; joinedAt: Date };

/** The lists a member sees; null for a person without a family. */
export async function readFamilyLists(caller: FamilyCaller): Promise<FamilyListSummary[] | null> {
  const { userId } = caller;
  const [row] = await prisma.$queryRaw<(Seen & { lists: SummaryRow[] | null })[]>`
    SELECT me."familyId", me."joinedAt", (
      SELECT json_agg(row_to_json(s) ORDER BY s."completedAt" DESC NULLS FIRST, s."createdAt", s.id)
      FROM (SELECT ${summarySql(userId)} FROM family_lists l
            WHERE l."familyId" = me."familyId" AND ${visibleFamilyListSql(userId)}) s
    ) AS lists
    FROM family_members me WHERE me."userId" = ${userId}`;
  return row && isSameMembership(caller, row)
    ? (row.lists ?? []).map((list) => summaryOf(list, userId))
    : null;
}

type Names = { name: string; nameEn: string | null; nameEs: string | null };
type Pictures = {
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: unknown;
};
/** The shape of an item of a personal list, so the same row component shows it. */
export type FamilyListItem = {
  id: string;
  isPurchased: boolean;
  note: string | null;
  product: Names &
    Pictures & {
      /** The id of the item when the product is gone. */
      id: string;
      isCustom: boolean;
      /** Null: the product is gone, only its stored names are left. */
      category:
        | (Names & { emoji: string; order: number; imageUrl: string | null; isCustom: boolean })
        | null;
    };
  /** Always a shared one, so `isOwn` is false: a family list shows no own variant to anybody. */
  variant: (Names & Pictures & { id: string; isOwn: false }) | null;
};

export type FamilyListView = FamilyListSummary & {
  items: FamilyListItem[];
  /** Who bought how many of the bought items, most first. */
  buyers: (FamilyActor & { count: number })[];
  completedBy: FamilyActor | null;
};

/** One list with its items; null for an id the person may not see, whatever the reason is. */
export async function readFamilyList(
  caller: FamilyCaller,
  listId: string
): Promise<FamilyListView | null> {
  const { userId } = caller;
  // A product or a variant is joined only while a family list may show it. A product that became
  // somebody's private one, or a variant of another product, leaves the stored names of the item. A
  // row that points at an own variant of a person is a wrong one: it shows no variant at all.
  const [row] = await prisma.$queryRaw<
    (Seen &
      SummaryRow & {
        completedBy: FamilyActor | null;
        buyers: { person: FamilyActor | null; count: number }[] | null;
        items: FamilyListItem[] | null;
      })[]
  >`
    SELECT me."familyId", me."joinedAt", ${summarySql(userId)},
      CASE WHEN l."completedAt" IS NOT NULL
        THEN coalesce(${actorSql(Prisma.sql`l."completedById"`)}, '{}'::json) END AS "completedBy",
      (SELECT json_agg(json_build_object('person', ${actorSql(Prisma.sql`b."purchasedById"`)},
                                         'count', b.count) ORDER BY b.count DESC, b."purchasedById")
       FROM (SELECT i."purchasedById", count(*)::int AS count FROM family_items i
             WHERE i."listId" = l.id AND i."isPurchased" GROUP BY i."purchasedById") b) AS buyers,
      (SELECT json_agg(json_build_object(
          'id', i.id, 'isPurchased', i."isPurchased", 'note', i.note,
          'product', json_build_object(
            'id', coalesce(p.id, i.id),
            'name', coalesce(p.name, i."productName"),
            'nameEn', CASE WHEN p.id IS NULL THEN i."productNameEn" ELSE p."nameEn" END,
            'nameEs', CASE WHEN p.id IS NULL THEN i."productNameEs" ELSE p."nameEs" END,
            'isCustom', coalesce(p."isCustom", false),
            'imageUrl', p."imageUrl", 'imageTextLocale', p."imageTextLocale",
            'localizedImages', p."localizedImages",
            'category', CASE WHEN c.id IS NOT NULL THEN json_build_object(
              'name', c.name, 'nameEn', c."nameEn", 'nameEs', c."nameEs", 'emoji', c.emoji,
              'order', c."order", 'imageUrl', c."imageUrl", 'isCustom', c."isCustom") END),
          'variant', CASE
            WHEN v.id IS NOT NULL THEN json_build_object(
              'id', v.id, 'name', v.name, 'nameEn', v."nameEn", 'nameEs', v."nameEs",
              'imageUrl', v."imageUrl", 'imageTextLocale', v."imageTextLocale",
              'localizedImages', v."localizedImages", 'isOwn', false)
            WHEN i."variantName" IS NOT NULL AND stored."createdById" IS NULL THEN json_build_object(
              'id', i.id, 'name', i."variantName", 'nameEn', i."variantNameEn",
              'nameEs', i."variantNameEs", 'imageUrl', NULL, 'imageTextLocale', NULL,
              'localizedImages', NULL, 'isOwn', false) END
        ) ORDER BY i."createdAt", i.id)
       FROM family_items i
       LEFT JOIN products p ON p.id = i."productId" AND ${familyProductsSql(Prisma.sql`me."familyId"`)}
       LEFT JOIN categories c ON c.id = p."categoryId"
       LEFT JOIN product_variants stored ON stored.id = i."variantId"
       LEFT JOIN product_variants v ON v.id = stored.id AND v."productId" = p.id
         AND ${SHARED_VARIANTS_SQL}
       WHERE i."listId" = l.id) AS items
    FROM family_members me
    JOIN family_lists l ON l."familyId" = me."familyId" AND ${visibleFamilyListSql(userId)}
    WHERE me."userId" = ${userId} AND l.id = ${listId}`;
  if (!row || !isSameMembership(caller, row)) return null;
  return {
    ...summaryOf(row, userId),
    items: row.items ?? [],
    buyers: (row.buyers ?? []).map(({ person, count }) => ({ ...(person ?? nobody), count })),
    completedBy: row.completedBy && { ...nobody, ...row.completedBy },
  };
}

// ---------------------------------------------------------------------------
// Writing. Locks, membership, list, state: always in this order, then the change.
// ---------------------------------------------------------------------------

type ListWork<T> = (tx: Tx, access: FamilyAccess, list: LockedList) => Promise<T>;

function changeList<T>(caller: FamilyCaller, listId: string, run: ListWork<T>): Promise<T> {
  return familyTransaction(async (tx) => {
    const access = await requireFamily(tx, caller);
    return run(tx, access, await requireList(tx, access, listId));
  });
}

function changeOpenList<T>(caller: FamilyCaller, listId: string, run: ListWork<T>): Promise<T> {
  return changeList(caller, listId, async (tx, access, list) => {
    if (list.completedAt) throw new FamilyError('LIST_COMPLETED');
    return run(tx, access, list);
  });
}

const touchList = (tx: Tx, listId: string) =>
  tx.familyList.update({ where: { id: listId }, data: { updatedAt: new Date() } });

/** Changes the items of a list that is still open. A draft is the author's own and has no events. */
function changeItems<T>(caller: FamilyCaller, listId: string, run: ListWork<T>): Promise<T> {
  return changeOpenList(caller, listId, async (tx, access, list) => {
    const result = await run(tx, access, list);
    await touchList(tx, listId);
    return result;
  });
}

/** Journal entries about items: none while the list is a draft. */
async function recordItemEvents(
  tx: Tx,
  access: FamilyAccess,
  list: LockedList,
  type: FamilyEventType,
  items: Parameters<typeof recordFamilyEvents>[2][number]['item'][]
) {
  if (!list.publishedAt) return;
  await recordFamilyEvents(
    tx,
    access,
    items.map((item) => ({ type, list, item }))
  );
}

/** A new draft, seen by its author only. */
export async function createFamilyList(caller: FamilyCaller, name: string): Promise<string> {
  return familyTransaction(async (tx) => {
    const { familyId, userId } = await requireFamily(tx, caller);
    const list = await tx.familyList.create({
      data: { familyId, name, authorId: userId },
      select: { id: true },
    });
    return list.id;
  });
}

type CatalogueRow = Names & { id: string };

// The rows stay locked until the items are written, so a product or a variant that is deleted at the
// same time is either copied before that or not found.
async function lockProducts(
  tx: Tx,
  familyId: string,
  productIds: string[]
): Promise<Map<string, CatalogueRow>> {
  const rows = await tx.$queryRaw<CatalogueRow[]>`
    SELECT p.id, p.name, p."nameEn", p."nameEs" FROM products p
    WHERE p.id = ANY(${productIds}::text[]) AND ${visibleProductsSql({ familyId })}
    ORDER BY p.id FOR SHARE OF p`;
  return new Map(rows.map((row) => [row.id, row]));
}

async function lockVariants(
  tx: Tx,
  familyId: string,
  variantIds: string[]
): Promise<Map<string, CatalogueRow & { productId: string }>> {
  if (variantIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<(CatalogueRow & { productId: string })[]>`
    SELECT v.id, v.name, v."nameEn", v."nameEs", v."productId" FROM product_variants v
    WHERE v.id = ANY(${variantIds}::text[]) AND ${visibleVariantsSql({ familyId })}
    ORDER BY v.id FOR SHARE OF v`;
  return new Map(rows.map((row) => [row.id, row]));
}

export type NewFamilyItem = { productId: string; variantId: string | null; note: string | null };

/** A note as it is stored: trimmed, and null when empty. Null instead of an object: not a note. */
export function parseFamilyNote(value: unknown): { note: string | null } | null {
  if (value === null) return { note: null };
  if (typeof value !== 'string' || !isStorableText(value)) return null;
  const note = value.trim();
  return note.length > FAMILY_NOTE_MAX_LENGTH ? null : { note: note || null };
}

const unique = (ids: (string | null)[]) => [...new Set(ids.filter((id): id is string => !!id))];
// Items of one batch keep the order in which they were chosen.
const inOrder = (start: number, index: number) => new Date(start + index);

/**
 * Writes the items with the names of their products and the journal entries; for a list that the
 * transaction has locked and found open.
 */
export async function insertFamilyItems(
  tx: Tx,
  access: FamilyAccess,
  list: LockedList,
  items: NewFamilyItem[]
): Promise<void> {
  const products = await lockProducts(tx, access.familyId, unique(items.map((i) => i.productId)));
  const variants = await lockVariants(tx, access.familyId, unique(items.map((i) => i.variantId)));
  const start = Date.now();
  const rows = items.map(({ productId, variantId, note }, index) => {
    const product = products.get(productId);
    if (!product) throw new FamilyError('PRODUCT_NOT_FOUND');
    const variant = variantId ? variants.get(variantId) : undefined;
    if (variantId && variant?.productId !== productId) throw new FamilyError('VARIANT_MISMATCH');
    return {
      listId: list.id,
      productId,
      variantId,
      productName: product.name,
      productNameEn: product.nameEn,
      productNameEs: product.nameEs,
      variantName: variant?.name ?? null,
      variantNameEn: variant?.nameEn ?? null,
      variantNameEs: variant?.nameEs ?? null,
      note,
      addedById: access.userId,
      createdAt: inOrder(start, index),
    };
  });
  await tx.familyItem.createMany({ data: rows });
  await recordItemEvents(tx, access, list, 'item_added', rows);
  await touchList(tx, list.id);
}

/** Adds the whole batch or nothing. The same product may be added again with another note. */
export async function addFamilyItems(
  caller: FamilyCaller,
  listId: string,
  items: NewFamilyItem[]
): Promise<number> {
  await changeOpenList(caller, listId, (tx, access, list) =>
    insertFamilyItems(tx, access, list, items)
  );
  return items.length;
}

const ITEM_FIELDS = {
  id: true,
  isPurchased: true,
  productName: true,
  productNameEn: true,
  productNameEs: true,
} as const;

async function requireItem(tx: Tx, listId: string, itemId: string) {
  const item = await tx.familyItem.findFirst({
    where: { id: itemId, listId },
    select: ITEM_FIELDS,
  });
  if (!item) throw new FamilyError('FAMILY_NOT_FOUND');
  return item;
}

export async function removeFamilyItem(caller: FamilyCaller, listId: string, itemId: string) {
  await changeItems(caller, listId, async (tx, access, list) => {
    const item = await requireItem(tx, listId, itemId);
    await recordFamilyRemoval(tx, access.familyId, { reason: 'item_removed', itemId: item.id });
    await tx.familyItem.delete({ where: { id: item.id } });
    await recordItemEvents(tx, access, list, 'item_removed', [item]);
  });
}

export async function updateFamilyItem(
  caller: FamilyCaller,
  listId: string,
  itemId: string,
  { isPurchased, note }: { isPurchased?: boolean; note?: string | null }
) {
  await changeItems(caller, listId, async (tx, access, list) => {
    const item = await requireItem(tx, listId, itemId);
    // A repeated mark changes nothing: the first buyer stays.
    const marks = isPurchased !== undefined && isPurchased !== item.isPurchased;
    await tx.familyItem.update({
      where: { id: item.id },
      data: {
        ...(note !== undefined && { note }),
        ...(marks && {
          isPurchased,
          purchasedAt: isPurchased ? new Date() : null,
          purchasedById: isPurchased ? access.userId : null,
        }),
      },
    });
    if (marks) {
      const type = isPurchased ? 'item_bought' : 'item_unmarked';
      await recordItemEvents(tx, access, list, type, [item]);
    }
  });
}

/**
 * Shows the draft to the family, for one buyer of it or, with null, for everybody. A repeated press
 * has no second effect: the first buyer stays.
 */
export async function publishFamilyList(
  caller: FamilyCaller,
  listId: string,
  assigneeId: string | null = null
) {
  await changeList(caller, listId, async (tx, access, list) => {
    const memberIds = access.members.map(({ userId }) => userId);
    if (assigneeId !== null && !memberIds.includes(assigneeId)) {
      throw new FamilyError('BUYER_NOT_FOUND');
    }
    if (list.publishedAt) return;
    if ((await tx.familyItem.count({ where: { listId } })) === 0) {
      throw new FamilyError('LIST_EMPTY');
    }
    await tx.familyList.update({
      where: { id: listId },
      data: { publishedAt: new Date(), assigneeId },
    });
    await recordFamilyEvents(tx, access, [{ type: 'list_published', list }]);
    await notifyFamily(tx, access, {
      event: 'list_published',
      listId,
      to: assigneeId === null ? memberIds : [assigneeId],
    });
  });
}

/** Ends the shopping. The first person who completes the list stays it, whoever presses after. */
export async function completeFamilyList(caller: FamilyCaller, listId: string) {
  await changeList(caller, listId, async (tx, access, list) => {
    if (list.completedAt) return;
    if (!list.publishedAt) throw new FamilyError('LIST_DRAFT');
    const items = await tx.familyItem.findMany({
      where: { listId },
      select: { isPurchased: true, purchasedById: true },
    });
    if (items.length === 0) throw new FamilyError('LIST_EMPTY');
    await tx.familyList.update({
      where: { id: listId },
      data: { completedAt: new Date(), completedById: access.userId },
    });
    const bought = items.filter((item) => item.isPurchased);
    const counts = new Map<string | null, number>();
    for (const { purchasedById } of bought) {
      counts.set(purchasedById, (counts.get(purchasedById) ?? 0) + 1);
    }
    const data: ListResult = {
      total: items.length,
      bought: bought.length,
      buyers: [...counts].map(([userId, count]) => ({ userId, count })),
    };
    await recordFamilyEvents(tx, access, [{ type: 'list_completed', list, data }]);
    await notifyFamily(tx, access, {
      event: 'list_completed',
      listId,
      to: [list.authorId, list.assigneeId],
      data,
    });
  });
}

/**
 * «Buy again»: a new draft of the person who pressed, with the items, names and notes of a completed
 * list, unmarked. A product that is gone, or that a family list may not show any more, is kept by
 * its stored names; nothing is put in its place.
 */
export async function buyFamilyListAgain(caller: FamilyCaller, listId: string): Promise<string> {
  return changeList(caller, listId, async (tx, access, list) => {
    if (!list.completedAt) throw new FamilyError('LIST_NOT_COMPLETED');
    const items = await tx.familyItem.findMany({
      where: { listId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        productId: true,
        variantId: true,
        productName: true,
        productNameEn: true,
        productNameEs: true,
        variantName: true,
        variantNameEn: true,
        variantNameEs: true,
        note: true,
      },
    });
    const products = await lockProducts(tx, access.familyId, unique(items.map((i) => i.productId)));
    const variants = await lockVariants(tx, access.familyId, unique(items.map((i) => i.variantId)));
    const start = Date.now();
    const copy = await tx.familyList.create({
      data: { familyId: access.familyId, name: list.name, authorId: access.userId },
      select: { id: true },
    });
    await tx.familyItem.createMany({
      data: items.map(({ productId, variantId, ...stored }, index) => {
        const product = productId && products.has(productId) ? productId : null;
        const variant = variantId ? variants.get(variantId) : undefined;
        return {
          ...stored,
          listId: copy.id,
          productId: product,
          variantId: product && variant?.productId === product ? variantId : null,
          addedById: access.userId,
          createdAt: inOrder(start, index),
        };
      }),
    });
    return copy.id;
  });
}

/** A draft is deleted by its author, a published list by its author or the organizer. */
export async function deleteFamilyList(caller: FamilyCaller, listId: string) {
  await changeList(caller, listId, async (tx, access, list) => {
    if (list.authorId !== access.userId && !access.isOrganizer) {
      throw new FamilyError('LIST_DELETE_FORBIDDEN');
    }
    await recordFamilyRemoval(tx, access.familyId, { reason: 'list_deleted', listId });
    await tx.familyList.delete({ where: { id: listId } });
    if (list.publishedAt) {
      await recordFamilyEvents(tx, access, [
        { type: 'list_deleted', list: { id: null, name: list.name } },
      ]);
    }
  });
}
