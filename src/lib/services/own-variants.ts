import { Prisma } from '@prisma/client';
import { VARIANT_OMIT } from '@/lib/catalog-omit';
import { localizedName } from '@/lib/catalog-name';
import { prisma } from '@/lib/prisma';
import { cardId, type ProductCard } from '@/lib/product-card';
import type { Confirmation } from '@/lib/product-choice';
import type { CatalogLocale } from '@/lib/product-image';
import { markVariant, visibleProductsWhere, type ProductScope } from '@/lib/product-visibility';
import { nameKey } from '@/lib/product-words';
import { lockProductCreation } from '@/lib/services/product-creation';
import { findVariantNameCards } from '@/lib/services/product-search';

// The writes of a person's own variant of a product (AGE-1980): create, rename and delete. An
// administrator makes a shared variant of a shared product with the same press.

type Tx = Prisma.TransactionClient;

/** The search did not answer. It is never read as "nothing found". */
export class VariantSearchError extends Error {
  constructor(cause: unknown) {
    super('The search before saving a variant failed', { cause });
    this.name = 'VariantSearchError';
  }
}

export type SaveRequest = {
  userId: string;
  productId: string;
  /** Present for a rename. */
  variantId?: string;
  name: string;
  confirmation?: Confirmation;
  locale: CatalogLocale;
};

type Refusal =
  /** The person, the product or the variant to change is not there, whatever the reason. */
  { status: 'not-found' } | { status: 'choice'; canReject: boolean; cards: ProductCard[] };

/** Who is asking and what the save may be about; read again after the locks. */
async function decide(
  db: Tx,
  { userId, productId, variantId, name, confirmation, locale }: SaveRequest
): Promise<Refusal | { status: 'free'; shared: boolean }> {
  const person = await db.user.findUnique({
    where: { id: userId },
    select: { role: true, isGuest: true },
  });
  if (!person || person.isGuest) return { status: 'not-found' };
  const parent = await db.product.findFirst({
    where: { id: productId, ...visibleProductsWhere({ userId }) },
    select: { id: true, name: true, nameEn: true, nameEs: true, isGlobal: true },
  });
  if (!parent || (variantId && !(await ownVariant(db, { userId, productId, variantId })))) {
    return { status: 'not-found' };
  }

  const shared = !variantId && parent.isGlobal && person.role === 'ADMIN';
  // A private name neither stops a shared variant nor shows itself to its author.
  const scope: ProductScope = { userId: shared ? null : userId };
  const { taken, similar } = await findVariantNameCards({
    name,
    parent: { id: parent.id, name: localizedName(parent, locale) },
    variantId,
    locale,
    db,
    ...scope,
  }).catch((error) => {
    throw isLockRefusal(error) ? error : new VariantSearchError(error);
  });
  if (taken.length > 0) return { status: 'choice', canReject: false, cards: taken };
  const rejected = new Set(
    confirmation && nameKey(confirmation.name) === nameKey(name) ? confirmation.rejected : []
  );
  if (!similar.every((card) => rejected.has(cardId(card)))) {
    return { status: 'choice', canReject: true, cards: similar };
  }
  return { status: 'free', shared };
}

const ownVariant = (
  db: Tx,
  { userId, productId, variantId }: { userId: string; productId: string; variantId: string }
) =>
  db.productVariant.findFirst({
    where: {
      id: variantId,
      productId,
      createdById: userId,
      product: visibleProductsWhere({ userId }),
    },
    select: { id: true },
  });

/** The decision before the transaction: what it refuses is no attempt to save. */
export const decideVariant = (save: SaveRequest) => decide(prisma, save);

/** Decides once more under the locks and writes. */
export function saveVariant(save: SaveRequest) {
  const { userId, productId, variantId, name, locale } = save;
  return variantTransaction(save, async (tx) => {
    const decision = await decide(tx, save);
    if (decision.status !== 'free') return decision;
    // One name in every language, so it is shown and found the same in each (FR-3).
    const names = { name, nameEn: name, nameEs: locale === 'es' ? name : null };
    const query = { omit: { ...VARIANT_OMIT, createdById: false } } as const;
    const variant = variantId
      ? await tx.productVariant.update({ where: { id: variantId }, data: names, ...query })
      : await tx.productVariant.create({
          data: { ...names, emoji: '', productId, createdById: decision.shared ? null : userId },
          ...query,
        });
    return { status: 'saved' as const, variant: markVariant(variant, userId) };
  });
}

/** Whether the variant was there and own. Its items stay as the plain product. */
export function deleteOwnVariant(target: {
  userId: string;
  productId: string;
  variantId: string;
}): Promise<boolean> {
  return variantTransaction(target, async (tx) => {
    if (!(await ownVariant(tx, target))) return false;
    await tx.productVariant.delete({ where: { id: target.variantId } });
    return true;
  });
}

/**
 * The one order of locks of the three writes (FR-5). The tables come first and without waiting:
 * ROW EXCLUSIVE is the mode of any ordinary write, so it stops nobody but meets the lock of a
 * catalogue tool here, before this transaction holds a row. Then the person as in an account
 * deletion, the creations of the same names, and the parent, which the product editor locks too.
 * `run` reads everything again, in statements that began after the last lock was given.
 */
function variantTransaction<T>(
  { userId, productId }: { userId: string; productId: string },
  run: (tx: Tx) => Promise<T>
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '4s'`;
      await tx.$executeRaw`LOCK TABLE products, product_variants, items, variant_favorites,
        list_history_items, family_items IN ROW EXCLUSIVE MODE NOWAIT`;
      const [person] = await tx.$queryRaw<{ role: string }[]>`
        SELECT role FROM users WHERE id = ${userId} FOR KEY SHARE`;
      if (person) await lockProductCreation(tx, { id: userId, role: person.role });
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR NO KEY UPDATE`;
      return run(tx);
    },
    // Longer than the three waits of the locks together. Every check needs a new snapshot.
    { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 20_000 }
  );
}

/**
 * Whether the database refused a transaction because of a lock: a table held by a tool or a wait
 * over the limit (55P03), a deadlock (40P01), or the time of the transaction. Nothing of it was
 * written, and the same request may be sent again.
 */
export function isLockRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, meta } = error as { code?: unknown; meta?: unknown };
  if (code === 'P2034' || code === 'P2028') return true;
  return /\b(55P03|40P01)\b/.test(JSON.stringify([meta, error.cause]) ?? '');
}
