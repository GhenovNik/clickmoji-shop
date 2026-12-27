import type { Prisma, PrismaClient } from '@prisma/client';
import { AI_INPUT_LIMITS, CATEGORY_ID_PATTERN } from '@/lib/ai-input-validation';
import { PRODUCT_OMIT, VARIANT_OMIT } from '@/lib/catalog-omit';
import type { CatalogLocale } from '@/lib/product-image';
import type { ProductCard } from '@/lib/product-card';
import { decide, type Confirmation, type Decision, type ProductDraft } from '@/lib/product-choice';
import { productWords } from '@/lib/product-words';
import type { ProductScope } from '@/lib/product-visibility';
import { searchManyProducts } from '@/lib/services/product-search';

// Creating a product from a draft, for smart-create and the text import (AGE-1979).

// More cards than one search can show for a name and both names of its draft.
const MAX_REJECTED_IDS = 100;

type Creator = { id: string; role: string | null | undefined };

const isAdmin = (user: Creator) => user.role === 'ADMIN';

export function readDraftName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim();
  const usable = name.length <= AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH && productWords(name)[0];
  return usable ? name : null;
}

/** A draft is input even though the server wrote it: undefined = absent, null = unusable. */
export function readDraft(value: unknown): ProductDraft | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const { nameRu: ru, nameEn: en, categoryId } = value as Record<string, unknown>;
  const nameRu = readDraftName(ru);
  const nameEn = readDraftName(en);
  if (!nameRu || !nameEn) return null;
  if (typeof categoryId !== 'string' || !CATEGORY_ID_PATTERN.test(categoryId)) return null;
  return { nameRu, nameEn, categoryId };
}

/** The typed name as the Spanish name of a new card; null when it cannot be one. */
export function readSpanishName(value: unknown): string | null {
  return readDraftName(typeof value === 'string' ? value.normalize('NFC') : value);
}

/**
 * A draft of smart-create. Its Spanish name is never a value of its own: it must be the very name
 * this request is about, so a save cannot swap in another one. The import reads `readDraft`, which
 * drops the field.
 */
export function readSmartDraft(value: unknown, typedName: string): ProductDraft | null | undefined {
  const draft = readDraft(value);
  if (!draft) return draft;
  const { nameEs } = value as Record<string, unknown>;
  if (nameEs === undefined || nameEs === null) return draft;
  const spanish = readSpanishName(nameEs);
  return spanish && spanish === readSpanishName(typedName) ? { ...draft, nameEs: spanish } : null;
}

/** A malformed confirmation is an absent one: it can only make the server ask again. */
export function readConfirmation(
  value: unknown,
  read: (draft: unknown) => ProductDraft | null | undefined = readDraft
): Confirmation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { name, rejected, draft: rawDraft } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !Array.isArray(rejected)) return undefined;
  if (rejected.length > MAX_REJECTED_IDS) return undefined;
  if (!rejected.every((id): id is string => typeof id === 'string')) return undefined;
  const draft = read(rawDraft);
  if (draft === null) return undefined;
  return { name, rejected, ...(draft && { draft }) };
}

/** Searches for the current cards of a name and its draft and applies the FR-6 table to them. */
export async function decideByName({
  name,
  draft,
  confirmation,
  locale,
  db,
  excludeProductId,
  ...scope
}: {
  name: string;
  draft?: ProductDraft;
  confirmation?: Confirmation;
  locale: CatalogLocale;
  db?: Pick<PrismaClient, '$queryRaw' | 'product'>;
  /** As in `searchManyProducts`: for a rename, the renamed product itself. */
  excludeProductId?: string;
} & ProductScope): Promise<Decision> {
  const [cards, draftRu, draftEn]: ProductCard[][] = await searchManyProducts({
    terms: draft ? [name, draft.nameRu, draft.nameEn] : [name],
    locale,
    db,
    excludeProductId,
    ...scope,
  });
  return decide({
    name,
    cards,
    draft,
    ...(draft && { draftCards: [draftRu, draftEn] }),
    confirmation,
  });
}

/**
 * Serializes the creations that could produce the same product: one user's private products, or
 * all shared ones. Search again after taking it, then create, in one transaction.
 */
export async function lockProductCreation(tx: Prisma.TransactionClient, user: Creator) {
  const scope = isAdmin(user) ? 'shared' : `user:${user.id}`;
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`product-create:${scope}`}, 0))`;
}

/** What every new product takes from its draft; whose it is comes from the caller. */
export const productFromDraft = (draft: ProductDraft) => ({
  name: draft.nameRu,
  nameEn: draft.nameEn,
  ...(draft.nameEs && { nameEs: draft.nameEs }),
  // The column is required; nothing reads or shows a stored emoji any more.
  emoji: '',
  categoryId: draft.categoryId,
  isCustom: false,
  imageUrl: null,
  emojiPending: true,
});

/** The new product as the answer to its creator shows it. */
export const CREATED_PRODUCT = {
  omit: PRODUCT_OMIT,
  include: { category: true, variants: { omit: VARIANT_OMIT } },
} as const;

/**
 * Count private creations in the same transaction as the insert. This historical
 * counter is independent of provider quotas and image generation credits.
 */
export async function createProductFromDraft(
  tx: Prisma.TransactionClient,
  user: Creator,
  draft: ProductDraft
) {
  if (!isAdmin(user)) {
    const { count } = await tx.user.updateMany({
      where: { id: user.id },
      data: { createdProductsCount: { increment: 1 } },
    });
    if (count === 0) throw new Error('Product creator no longer exists');
  }
  return tx.product.create({
    data: { ...productFromDraft(draft), isGlobal: isAdmin(user), createdById: user.id },
    ...CREATED_PRODUCT,
  });
}
