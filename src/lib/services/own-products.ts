import { Prisma } from '@prisma/client';
import type { Locale } from '@/i18n/config';
import {
  hasEveryValue,
  hasNoVisiblePicture,
  nameIsAlready,
  type OwnProduct,
} from '@/lib/own-product';
import { lockDraft, markSaved, moveDraft } from '@/lib/personal-emoji';
import { isPersonalPicturePath, personalPicturePath } from '@/lib/personal-picture-path';
import { prisma } from '@/lib/prisma';
import type { ProductCard } from '@/lib/product-card';
import type { Confirmation } from '@/lib/product-choice';
import { isVisibleSnapshotVariant, visibleVariantProductIds } from '@/lib/product-visibility';
import { isLockRefusal } from '@/lib/services/own-variants';
import { countSave, HourlyLimitReached } from '@/lib/services/own-product-limit';
import { savedPicture } from '@/lib/services/pending-emoji-request';
import { decideByName, lockProductCreation } from '@/lib/services/product-creation';

// «My products» (AGE-2090): a person reads, renames, moves to another category, clears the picture
// of and deletes their own products. No row of another person or of a family changes (INV-4).

type Tx = Prisma.TransactionClient;

/** The one meaning of «my product» (FR-2). The id of the person comes from the session only. */
export const ownProductWhere = (userId: string) =>
  ({ createdById: userId, isGlobal: false, familyId: null }) satisfies Prisma.ProductWhereInput;

const ROW = {
  id: true,
  name: true,
  nameEn: true,
  nameEs: true,
  categoryId: true,
  category: { select: { id: true, name: true, nameEn: true, nameEs: true } },
  imageUrl: true,
  // Only to tell whether the picture is cleared; it is never answered.
  imageUrlEn: true,
  imageTextLocale: true,
  localizedImages: true,
  isCustom: true,
  updatedAt: true,
  personalEmoji: { select: { productId: true } },
} satisfies Prisma.ProductSelect;
type Row = Prisma.ProductGetPayload<{ select: typeof ROW }>;

/** «The picture is removed already»: nothing to see, and nothing hidden behind it (FR-7). */
const isCleared = (row: Row) => !row.personalEmoji && !row.imageUrlEn && hasNoVisiblePicture(row);

function view(row: Row): OwnProduct {
  const { imageUrlEn: _imageUrlEn, personalEmoji: _personalEmoji, updatedAt, ...product } = row;
  return { ...product, updatedAt: updatedAt.toISOString(), hasPicture: !isCleared(row) };
}

/** Null when the account is gone. */
export async function listOwnProducts(userId: string): Promise<OwnProduct[] | null> {
  const rows = await prisma.product.findMany({
    where: ownProductWhere(userId),
    select: ROW,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  if (rows.length === 0 && !(await accountExists(userId))) return null;
  return rows.map(view);
}

export const accountExists = async (userId: string) =>
  (await prisma.user.count({ where: { id: userId } })) > 0;

/** The search for the name did not answer. It is never read as «nothing found». */
export class ProductSearchError extends Error {
  constructor(cause: unknown) {
    super('The search before saving a product failed', { cause });
    this.name = 'ProductSearchError';
  }
}

export type EditRequest = {
  userId: string;
  productId: string;
  /** The version the person has seen. */
  updatedAt: Date;
  name?: string;
  categoryId?: string;
  removeImage?: true;
  /** The draft to put on the product; it comes alone. */
  pictureToken?: string;
  confirmation?: Confirmation;
  locale: Locale;
};

type Write = { name: boolean; category: boolean; picture: boolean; replacement?: string };

export type EditDecision =
  | { status: 'not-found' }
  /** Every sent value is there already: a success that writes and spends nothing. */
  | { status: 'same'; product: OwnProduct }
  | { status: 'changed'; product: OwnProduct }
  | { status: 'no-category' }
  | { status: 'choice'; canReject: boolean; cards: ProductCard[] }
  | { status: 'write'; product: OwnProduct; write: Write; version: Date };

/**
 * Steps 2 to 6 of FR-5. It runs once before the transaction and once more under its locks, with
 * statements of its own: whatever changed meanwhile decides again.
 */
export async function decideEdit(edit: EditRequest, db: Tx = prisma): Promise<EditDecision> {
  const { userId, productId, name, categoryId, removeImage, pictureToken } = edit;
  const { confirmation, locale } = edit;
  const row = await db.product.findFirst({
    where: { id: productId, ...ownProductWhere(userId) },
    select: ROW,
  });
  if (!row) return { status: 'not-found' };
  const product = view(row);
  if (hasEveryValue(product, { name, categoryId, removeImage, pictureToken })) {
    return { status: 'same', product };
  }
  if (row.updatedAt.getTime() !== edit.updatedAt.getTime()) return { status: 'changed', product };

  const write: Write = {
    name: name !== undefined && !nameIsAlready(product, name),
    category: categoryId !== undefined && categoryId !== product.categoryId,
    picture: Boolean(removeImage) && product.hasPicture,
    // Whether the draft may be used is asked only under its locks, in `saveEdit`: a look without
    // them would take the draft that a twin of this request has just put for a gone one.
    replacement: pictureToken,
  };
  if (write.category) {
    // Locked, so that the category cannot go between this look and the write.
    const found = await db.$queryRaw<
      unknown[]
    >`SELECT id FROM categories WHERE id = ${categoryId} FOR KEY SHARE`;
    if (found.length === 0) return { status: 'no-category' };
  }
  if (write.name) {
    const decision = await decideByName({
      name: name!,
      confirmation,
      locale,
      userId,
      // The product and its own variants are not in their own way.
      excludeProductId: productId,
      db,
    }).catch((error) => {
      throw isLockRefusal(error) ? error : new ProductSearchError(error);
    });
    if (decision.action === 'use') {
      return { status: 'choice', canReject: false, cards: [decision.card] };
    }
    if (decision.action === 'choose') {
      return { status: 'choice', canReject: decision.reason === 'similar', cards: decision.cards };
    }
  }
  return { status: 'write', product, write, version: row.updatedAt };
}

/** Every write of this module makes a version that is later than the one before it. */
const nextVersion = (former: Date) => new Date(Math.max(Date.now(), former.getTime() + 1));

/** The one action that removes a picture, for the button and for a kept product (FR-7). */
async function clearPicture(tx: Tx, productId: string, version: Date) {
  await tx.personalEmoji.deleteMany({ where: { productId } });
  return tx.product.update({
    where: { id: productId },
    data: {
      imageUrl: null,
      imageUrlEn: null,
      localizedImages: Prisma.DbNull,
      imageTextLocale: null,
      isCustom: false,
      emojiPending: true,
      updatedAt: nextVersion(version),
    },
    select: ROW,
  });
}

/**
 * The former personal picture goes, the draft takes its place under its own token, and a former
 * picture of the storage is left there (FR-19). The draft is locked by the caller.
 */
async function replacePicture(
  tx: Tx,
  productId: string,
  draft: { token: string; attemptId: string },
  version: Date
) {
  await tx.personalEmoji.deleteMany({ where: { productId } });
  await moveDraft(tx, draft.token, productId);
  const row = await tx.product.update({
    where: { id: productId },
    data: {
      ...savedPicture(personalPicturePath(draft.token)),
      imageUrlEn: null,
      localizedImages: Prisma.DbNull,
      updatedAt: nextVersion(version),
    },
    select: ROW,
  });
  await markSaved(tx, draft.token, draft.attemptId);
  return row;
}

const ATTEMPTS = 3;

/** The list changed between the lock of the lists and the lock of the product: start again. */
export class ListsChanged extends Error {}

/** The transaction is surely rolled back and may run again: nothing is written, no unit taken. */
export const isKnownRollback = (error: unknown) =>
  error instanceof ListsChanged || isLockRefusal(error);

/** The commit of a save did not answer as it should: nobody knows whether it is written. */
export class UnknownOutcomeError extends Error {
  constructor(cause: unknown) {
    super('The commit of a save failed', { cause });
    this.name = 'UnknownOutcomeError';
  }
}

export type EditOutcome =
  | Exclude<EditDecision, { status: 'write' }>
  | { status: 'no-account' }
  /** The draft of the token cannot be put: nothing is written. */
  | { status: 'picture-unavailable'; reason: 'expired' | 'replaced' | 'gone' }
  | { status: 'limit'; resetAt: number }
  | { status: 'saved'; product: OwnProduct };

/**
 * The tables come first and without waiting: ROW EXCLUSIVE is the mode of any ordinary write, so it
 * stops nobody but meets the lock of a catalogue tool here, before this transaction holds a row.
 * Then the person, as an account deletion locks them first. Null when the account is gone.
 */
async function lockPerson(tx: Tx, userId: string) {
  await tx.$executeRaw`SET LOCAL lock_timeout = '4s'`;
  await tx.$executeRaw`LOCK TABLE products, product_variants, items, lists, favorites,
    variant_favorites, personal_emojis, list_history_items, family_items
    IN ROW EXCLUSIVE MODE NOWAIT`;
  const [person] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId} FOR KEY SHARE`;
  return person ?? null;
}

const TRANSACTION = {
  // Every statement needs a new snapshot: everything is read again after the last lock.
  isolationLevel: 'ReadCommitted',
  maxWait: 5_000,
  timeout: 20_000,
} as const;

/** Runs a transaction again after a known rollback; the last one is thrown on. */
async function retried<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isKnownRollback(error) || attempt === ATTEMPTS) throw error;
    }
  }
}

/**
 * Decides once more under the locks and writes (FR-8). The locks of an edit: the person, the
 * creations of the private products of this person (also of an administrator), the product FOR NO
 * KEY UPDATE, which an import that holds KEY SHARE on it does not wait for.
 *
 * The hourly limit is the very last step, after the write and in the same transaction: a refusal, a
 * repeat or a rollback takes no unit, and a committed save has taken exactly one (FR-5).
 */
export async function saveEdit(edit: EditRequest): Promise<EditOutcome> {
  const { userId, productId, name, categoryId, locale } = edit;
  const transaction = async () => {
    // Set once nothing but the commit is left.
    let committing = false;
    try {
      return await prisma.$transaction(async (tx): Promise<EditOutcome> => {
        if (!(await lockPerson(tx, userId))) return { status: 'no-account' };
        await lockProductCreation(tx, { id: userId, role: 'USER' });
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR NO KEY UPDATE`;
        const decision = await decideEdit(edit, tx);
        if (decision.status !== 'write') return decision;

        const { write } = decision;
        let version = decision.version;
        let row: Row | null = null;
        // An empty token is a token too: it is no draft of anybody.
        if (write.replacement !== undefined) {
          const token = write.replacement;
          const draft = await lockDraft(tx, userId, token);
          if (draft.state !== 'ready') {
            const reason =
              draft.state === 'expired' || draft.state === 'replaced' ? draft.state : 'gone';
            return { status: 'picture-unavailable', reason };
          }
          row = await replacePicture(tx, productId, { token, attemptId: draft.attemptId }, version);
        }
        if (write.picture) {
          row = await clearPicture(tx, productId, version);
          version = row.updatedAt;
        }
        if (write.name || write.category) {
          row = await tx.product.update({
            where: { id: productId },
            data: {
              // One name in every language: no former Spanish name stays.
              ...(write.name && { name, nameEn: name, nameEs: locale === 'es' ? name : null }),
              ...(write.category && { categoryId }),
              // One version for one save.
              updatedAt: write.picture ? version : nextVersion(version),
            },
            select: ROW,
          });
        }
        await countSave(tx, userId);
        committing = true;
        return { status: 'saved', product: view(row!) };
      }, TRANSACTION);
    } catch (error) {
      throw committing && !isKnownRollback(error) ? new UnknownOutcomeError(error) : error;
    }
  };

  try {
    return await retried(transaction);
  } catch (error) {
    if (error instanceof HourlyLimitReached) return { status: 'limit', resetAt: error.resetAt };
    throw error;
  }
}

export type DeleteOutcome = 'deleted' | 'not-found' | 'no-account';

/**
 * Deletes a product of the person, or takes it from them when other people or a family use it
 * (FR-9). The locks (FR-8): the person, their lists that have the product or a variant of it, the
 * product FOR UPDATE, its variants FOR UPDATE. No advisory lock: nothing is created, and an import
 * takes its list before that lock. Everything is read after the last lock.
 */
export async function deleteOwnProduct(target: {
  userId: string;
  productId: string;
}): Promise<DeleteOutcome> {
  const { userId, productId } = target;
  return retried(() =>
    prisma.$transaction(async (tx): Promise<DeleteOutcome> => {
      if (!(await lockPerson(tx, userId))) return 'no-account';
      const lists = await tx.$queryRaw<{ id: string }[]>`
        SELECT l.id FROM lists l WHERE l."userId" = ${userId} AND EXISTS (
          SELECT 1 FROM items i WHERE i."listId" = l.id AND (i."productId" = ${productId}
            OR i."variantId" IN (SELECT v.id FROM product_variants v WHERE v."productId" = ${productId})))
        ORDER BY l.id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
      await tx.$queryRaw`
        SELECT id FROM product_variants WHERE "productId" = ${productId} ORDER BY id FOR UPDATE`;

      const product = await tx.product.findFirst({
        where: { id: productId, ...ownProductWhere(userId) },
        select: ROW,
      });
      if (!product) return 'not-found';
      // Every variant of the product, whoever owns it.
      const variants = await tx.productVariant.findMany({
        where: { productId },
        select: { id: true, createdById: true },
      });
      const variantIds = variants.map(({ id }) => id);
      const ofProduct = { OR: [{ productId }, { variantId: { in: variantIds } }] };

      // A list that got the product after the lock of the lists: a completion of it could hold that
      // list and wait for the product, so nothing waits here.
      const unlocked = await tx.item.count({
        where: { ...ofProduct, listId: { notIn: lists.map(({ id }) => id) }, list: { userId } },
      });
      if (unlocked > 0) throw new ListsChanged();

      await detachHistory(tx, userId, productId, variantIds);

      const foreign = await foreignReferences(tx, userId, productId, variants);
      if (!foreign.any) {
        await tx.product.delete({ where: { id: productId }, select: { id: true } });
        return 'deleted';
      }

      // Kept for the others, without an owner: nobody else's row changes, and mine go.
      await tx.item.deleteMany({ where: { productId, list: { userId } } });
      await tx.favorite.deleteMany({ where: { productId, userId } });
      await tx.variantFavorite.deleteMany({ where: { variantId: { in: variantIds }, userId } });
      await tx.productVariant.deleteMany({
        where: {
          id: { in: variantIds.filter((id) => !foreign.variantIds.has(id)) },
          createdById: userId,
        },
      });
      const personal = product.personalEmoji || isPersonalPicturePath(product.imageUrl ?? '');
      const version = personal
        ? (await clearPicture(tx, productId, product.updatedAt)).updatedAt
        : null;
      await tx.product.update({
        where: { id: productId },
        data: { createdById: null, updatedAt: version ?? nextVersion(product.updatedAt) },
        select: { id: true },
      });
      return 'deleted';
    }, TRANSACTION)
  );
}

/**
 * My history, one rule for both branches (FR-9). A row keeps of its variant only what it shows now;
 * a link to a variant of this product goes; a row about this product itself is marked and loses the
 * product and its pictures, so that it stays in the history without them.
 */
async function detachHistory(tx: Tx, userId: string, productId: string, variantIds: string[]) {
  const rows = await tx.listHistoryItem.findMany({
    where: { history: { userId }, OR: [{ productId }, { variantId: { in: variantIds } }] },
    select: { id: true, productId: true, variantId: true },
  });
  const visible = await visibleVariantProductIds(
    tx,
    userId,
    rows.flatMap(({ variantId }) => (variantId ? [variantId] : []))
  );
  const gone = new Set(variantIds);
  // Rows of the same treatment are written together.
  const groups = new Map<
    string,
    { ids: string[]; data: Prisma.ListHistoryItemUncheckedUpdateManyInput }
  >();
  for (const row of rows) {
    const hidden = row.variantId !== null && !isVisibleSnapshotVariant(row, visible);
    // A link already lost to SET NULL cannot be verified by deleting the product now.
    const verified = !!row.variantId && gone.has(row.variantId) && !hidden;
    const own = row.productId === productId;
    const key = `${hidden}${verified}${own}`;
    const group = groups.get(key) ?? {
      ids: [],
      data: {
        ...(hidden && {
          variantId: null,
          variantWasVisible: false,
          variantName: null,
          variantNameEn: null,
          variantNameEs: null,
          variantEmoji: null,
        }),
        ...(verified && { variantId: null, variantWasVisible: true }),
        ...(own && {
          productWasOwn: true,
          productId: null,
          productImageUrl: null,
          productImageUrlEn: null,
          localizedImages: Prisma.DbNull,
          imageTextLocale: null,
        }),
      },
    };
    group.ids.push(row.id);
    groups.set(key, group);
  }
  for (const { ids, data } of groups.values()) {
    if (Object.keys(data).length === 0) continue;
    await tx.listHistoryItem.updateMany({ where: { id: { in: ids } }, data });
  }
}

/** The rows of other people and of families that need the product or one of its variants. */
async function foreignReferences(
  tx: Tx,
  userId: string,
  productId: string,
  variants: { id: string; createdById: string | null }[]
) {
  const ids = variants.map(({ id }) => id);
  const ofProduct = { OR: [{ productId }, { variantId: { in: ids } }] };
  const select = { variantId: true } as const;
  const others = { userId: { not: userId } };
  const items = await tx.item.findMany({ where: { ...ofProduct, list: others }, select });
  const history = await tx.listHistoryItem.findMany({
    where: { ...ofProduct, history: others },
    select,
  });
  const family = await tx.familyItem.findMany({ where: ofProduct, select });
  const starred = await tx.variantFavorite.findMany({
    where: { variantId: { in: ids }, ...others },
    select,
  });
  const favorites = await tx.favorite.count({ where: { productId, ...others } });
  const theirs = variants.filter(({ createdById }) => createdById && createdById !== userId);

  const used = [items, history, family, starred];
  return {
    any: favorites > 0 || theirs.length > 0 || used.some((rows) => rows.length > 0),
    /** My variants that somebody else needs stay. */
    variantIds: new Set(used.flat().flatMap(({ variantId }) => (variantId ? [variantId] : []))),
  };
}
