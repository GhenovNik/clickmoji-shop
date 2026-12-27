import type { Prisma } from '@prisma/client';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { lockOwnedList } from '@/lib/list-lock';
import { prisma } from '@/lib/prisma';
import type { ProductDraft } from '@/lib/product-choice';
import type { ProductScope } from '@/lib/product-visibility';
import {
  beginImportWrite,
  earlierImportWrite,
  finishImportWrite,
  type ImportStep,
  type SaveGuard,
  type StoredStep,
  type WrittenLines,
} from '@/lib/services/import-request-store';
import { lockVisibleCards } from '@/lib/services/own-link-visibility';
import { offerPendingEmoji } from '@/lib/services/pending-emoji';
import { createProductFromDraft, lockProductCreation } from '@/lib/services/product-creation';
import type { LineTask } from '@/lib/services/text-import';

/** The list one transaction writes to, once it is locked. */
export type ImportWriter = {
  tx: Prisma.TransactionClient;
  /** Called once and before the search that decides whether a product has to be made. */
  beforeCreation: () => Promise<void>;
  create: (
    draft: ProductDraft
  ) => Promise<{ id: string; name: string; nameEn: string; nameEs: string | null }>;
  add: (item: {
    productId: string;
    variantId: string | null;
    note: string | null;
  }) => Promise<void>;
};

/**
 * The list an import goes to. It says which products a line may match, who may still write, and how
 * the rows are made. The steps themselves are the same for every list.
 */
export type ImportTarget = {
  scope: ProductScope;
  /** What makes two lists different for `importFingerprint`. */
  key: string | (string | number)[];
  /** Input that this kind of list cannot take; asked before anything is read for the step. */
  refuseInput?: (text: string, tasks: LineTask[]) => Response | null;
  /** Throws when the list takes no import. `repeated`: the step has written its rows before. */
  enter: (repeated: boolean) => Promise<void>;
  /**
   * For a right that may end during a wait: throws when nothing may be added to the list any more.
   * Asked again after every wait before a paid request and before its result is kept or shown; the
   * last statement before an answer with proposals of the AI.
   */
  check?: () => Promise<void>;
  /** Comes with `check`: saves such an answer only while the list is proven to take it. */
  saveWhileOpen?: SaveGuard;
  /** The same for what the step has already done: throws when it is not to be shown any more. */
  checkShown?: () => Promise<void>;
  /**
   * One transaction: takes the step, runs `fill`, stores what it returns. When another copy has
   * written the step, `fill` does not run. `fill` may run again after a deadlock.
   */
  write: (
    step: ImportStep,
    fill: (list: ImportWriter) => Promise<WrittenLines>
  ) => Promise<StoredStep>;
  offerPictures: (productIds: string[]) => Promise<PendingEmojiOffer>;
  /** After this copy has added rows; a failure changes nothing. */
  recordAdded?: () => Promise<unknown>;
};

export class ImportListGoneError extends Error {}
/** A product of a line was deleted while the step was written: nothing of the write is kept. */
export class ImportProductGoneError extends Error {}

/** Above the time of a write with a new product in each of its lines. */
export const IMPORT_WRITE_LIMITS = { timeout: 30_000, maxWait: 10_000 } as const;

/** A personal list. Only its owner knows it, so nobody can lose the right to it meanwhile. */
export const ownList = (
  user: { id: string; role: string | null | undefined },
  listId: string,
  recordAdded: () => Promise<unknown>
): ImportTarget => ({
  scope: { userId: user.id },
  key: listId,
  enter: async () => {
    const list = await prisma.list.findUnique({ where: { id: listId, userId: user.id } });
    if (!list) throw new ImportListGoneError();
  },
  write: (step, fill) =>
    prisma.$transaction(async (tx) => {
      if (!(await beginImportWrite(tx, step))) return earlierImportWrite(tx, step);
      if (!(await lockOwnedList(tx, listId, user.id))) throw new ImportListGoneError();
      const written = await fill({
        tx,
        beforeCreation: () => lockProductCreation(tx, user),
        create: (draft) => createProductFromDraft(tx, user, draft),
        add: async (item) => {
          const { productId, variantId } = item;
          const seen = await lockVisibleCards(
            tx,
            user.id,
            [productId],
            variantId ? [variantId] : []
          );
          if (
            !seen.products.has(productId) ||
            (variantId && seen.variants.get(variantId) !== productId)
          ) {
            throw new ImportProductGoneError();
          }
          await tx.item.create({ data: { listId, ...item } });
        },
      });
      return finishImportWrite(tx, step, written);
    }, IMPORT_WRITE_LIMITS),
  offerPictures: (productIds) => offerPendingEmoji(user.id, productIds, listId),
  recordAdded,
});
