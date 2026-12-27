import type { Prisma } from '@prisma/client';
import type { Locale } from '@/i18n/config';
import { DRAFT_LIFE_MS, recordExpiredCall } from '@/lib/image-ai-account';
import { logFailure } from '@/lib/log-failure';
import { personalPicturePath } from '@/lib/personal-picture-path';
import { prisma } from '@/lib/prisma';
import type { Confirmation, Decision } from '@/lib/product-choice';
import type { ProductCard } from '@/lib/product-card';
import {
  CREATED_PRODUCT,
  decideByName,
  lockProductCreation,
  productFromDraft,
  readSpanishName,
} from '@/lib/services/product-creation';
import { savedPicture } from '@/lib/services/pending-emoji-request';

// The pictures that people made for their own products (AGE-2098): reading, saving and forgetting them.
// The attempt and the draft are written with the money in image-ai-account.ts.
//
// The rule: `imageUrl` of a private product has the token of its row in `personal_emojis`, or there is
// no such row. Every change of the two is one transaction that locks the `users` row of the owner
// first. FOR KEY SHARE is enough: a deletion of the account waits for it, while another creation of a
// product, which holds the lock of the creations and then writes that row, does not.

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_EXPIRED_AT_ONCE = 100;

/**
 * Forgets at most 100 expired drafts of anybody. There is no scheduled job, so each request of the
 * forms does it first. A draft that is being replaced right now is skipped.
 */
export async function forgetExpiredDrafts(): Promise<void> {
  const now = new Date();
  try {
    await prisma.$executeRaw`
      DELETE FROM personal_emoji_drafts WHERE "expiresAt" <= ${now} AND "userId" IN (
        SELECT "userId" FROM personal_emoji_drafts WHERE "expiresAt" <= ${now}
        ORDER BY "expiresAt" LIMIT ${MAX_EXPIRED_AT_ONCE} FOR UPDATE SKIP LOCKED)`;
  } catch (error) {
    // Nobody can read them, so the request goes on.
    logFailure('Expired drafts were not deleted:', error);
  }
}

/**
 * The bytes for the owner: an unexpired draft, or the saved picture that its product shows now. One
 * statement, so a picture is never missing while a save moves it.
 */
export async function readPersonalPicture(
  userId: string,
  token: string
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!TOKEN.test(token)) return null;
  const [row] = await prisma.$queryRaw<Array<{ bytes: Uint8Array<ArrayBuffer> }>>`
    SELECT bytes FROM personal_emoji_drafts
    WHERE token = ${token} AND "userId" = ${userId} AND "expiresAt" > ${new Date()}
    UNION ALL
    SELECT e.bytes FROM personal_emojis e JOIN products p ON p.id = e."productId"
    WHERE e.token = ${token} AND e."userId" = ${userId} AND p."createdById" = ${userId}
      AND p."imageUrl" = ${personalPicturePath(token)}`;
  return row?.bytes ?? null;
}

export type PersonalDraftView = {
  token: string;
  imageUrl: string;
  name: string;
  source: string;
  expiresAt: Date;
};

export async function readDraft(userId: string): Promise<PersonalDraftView | null> {
  const draft = await prisma.personalEmojiDraft.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    select: { token: true, name: true, source: true, expiresAt: true },
  });
  return draft && { ...draft, imageUrl: personalPicturePath(draft.token) };
}

/** What became of the picture of one attempt. */
type PictureNow =
  | { state: 'draft'; draft: PersonalDraftView }
  | { state: 'saved'; token: string; productId: string }
  /** `gone`: it was saved, and its product or its picture is not there any more. */
  | { state: 'replaced' | 'expired' | 'gone' };

export type PressOutcome =
  | { outcome: 'running' }
  /** `counted`: it took one of the attempts of the month. */
  | { outcome: 'failed'; counted: boolean }
  | { outcome: 'stored'; picture: PictureNow };

/**
 * The outcome of one press for the person who made it with the same body. `unknown`: no call has this
 * id. `refused`: it is of another account or of another request, and nothing tells which.
 */
export async function outcomeOfPress(
  userId: string,
  callId: string,
  digest: string
): Promise<PressOutcome | 'unknown' | 'refused'> {
  const read = () => prisma.personalEmojiAttempt.findUnique({ where: { id: callId } });
  let attempt = await read();
  if (!attempt) {
    if (!(await prisma.imageAiCall.count({ where: { callId } }))) return 'unknown';
    // The first press may have been committed between the two reads.
    attempt = await read();
    // The record outlives the attempts of a deleted account.
    if (!attempt) return 'refused';
  }
  if (attempt.userId !== userId || attempt.requestDigest !== digest) return 'refused';
  if (attempt.outcome === 'running') {
    // Its function may have ended without a word; after two minutes the call is recorded as unknown.
    await recordExpiredCall();
    attempt = (await read()) ?? attempt;
  }
  if (attempt.outcome === 'running') return { outcome: 'running' };
  if (attempt.outcome !== 'stored' || !attempt.token) {
    return { outcome: 'failed', counted: attempt.outcome === 'failed' };
  }

  const { token } = attempt;
  const saved = await prisma.personalEmoji.findUnique({
    where: { token },
    select: { productId: true },
  });
  if (saved) {
    return { outcome: 'stored', picture: { state: 'saved', token, productId: saved.productId } };
  }
  const draft = await readDraft(userId);
  if (draft?.token === token) return { outcome: 'stored', picture: { state: 'draft', draft } };
  // Only now: a save may have ended between these reads.
  const latest = (await read()) ?? attempt;
  if (latest.savedAt) {
    const now = await prisma.personalEmoji.findUnique({
      where: { token },
      select: { productId: true },
    });
    return {
      outcome: 'stored',
      picture: now ? { state: 'saved', token, productId: now.productId } : { state: 'gone' },
    };
  }
  return { outcome: 'stored', picture: { state: lostState(attempt.finishedAt) } };
}

/** Why a picture that was not saved is not the draft any more. */
const lostState = (finishedAt: Date | null) =>
  finishedAt && finishedAt.getTime() + DRAFT_LIFE_MS <= Date.now() ? 'expired' : 'replaced';

type Draft =
  | { state: 'ready'; attemptId: string }
  /** The token was saved already. */
  | { state: 'used' | 'replaced' | 'expired' | 'unknown' };

/**
 * Locks the attempt of a token and then its draft, in this order everywhere, and tells whether the
 * draft of this person may be put on a product. A save and a replacement ask the same.
 */
export async function lockDraft(
  tx: Prisma.TransactionClient,
  userId: string,
  token: string
): Promise<Draft> {
  if (!TOKEN.test(token)) return { state: 'unknown' };
  const [attempt] = await tx.$queryRaw<
    Array<{ id: string; finishedAt: Date | null; savedAt: Date | null }>
  >`
    SELECT id, "finishedAt", "savedAt" FROM personal_emoji_attempts
    WHERE token = ${token} AND "userId" = ${userId} FOR UPDATE`;
  if (!attempt) return { state: 'unknown' };
  if (attempt.savedAt) return { state: 'used' };
  const [draft] = await tx.$queryRaw<Array<{ expired: boolean }>>`
    SELECT "expiresAt" <= ${new Date()} AS expired FROM personal_emoji_drafts
    WHERE token = ${token} AND "userId" = ${userId} FOR UPDATE`;
  if (!draft) return { state: lostState(attempt.finishedAt) };
  return draft.expired ? { state: 'expired' } : { state: 'ready', attemptId: attempt.id };
}

/** The bytes of a locked draft become the picture of a product that has none. */
export async function moveDraft(tx: Prisma.TransactionClient, token: string, productId: string) {
  await tx.$executeRaw`
    INSERT INTO personal_emojis (token, "userId", "productId", bytes, "createdAt")
    SELECT token, "userId", ${productId}, bytes, ${new Date()} FROM personal_emoji_drafts
    WHERE token = ${token}`;
}

/** The draft that was put on a product is over. */
export async function markSaved(tx: Prisma.TransactionClient, token: string, attemptId: string) {
  await tx.personalEmojiDraft.delete({ where: { token }, select: { token: true } });
  await tx.personalEmojiAttempt.update({ where: { id: attemptId }, data: { savedAt: new Date() } });
}

type SavedProduct = Prisma.ProductGetPayload<typeof CREATED_PRODUCT>;
export type SaveResult =
  | { status: 'saved' | 'already_saved'; product: SavedProduct }
  | { status: 'choice'; reason: 'exact' | 'similar'; cards: ProductCard[] }
  | { status: 'replaced' | 'expired' | 'gone' | 'unknown' | 'no_account' | 'no_category' };

/**
 * Makes the private product of the draft with this token. It takes no attempt and no money. A second
 * save finds what the first one has made, because both take the lock of the creations.
 */
export async function savePersonalPicture({
  userId,
  token,
  name,
  categoryId,
  confirmation,
  locale,
}: {
  userId: string;
  token: string;
  name: string;
  categoryId: string;
  confirmation?: Confirmation;
  locale: Locale;
}): Promise<SaveResult> {
  if (!TOKEN.test(token)) return { status: 'unknown' };
  return prisma.$transaction(
    async (tx): Promise<SaveResult> => {
      const [user] = await tx.$queryRaw<Array<{ role: string }>>`
        SELECT role::text FROM users WHERE id = ${userId} AND NOT "isGuest" FOR KEY SHARE`;
      if (!user) return { status: 'no_account' };
      // The private products of this person, also when it is an administrator.
      await lockProductCreation(tx, { id: userId, role: 'USER' });

      const draft = await lockDraft(tx, userId, token);
      if (draft.state === 'used') {
        const product = await tx.product.findFirst({
          where: { createdById: userId, personalEmoji: { token } },
          ...CREATED_PRODUCT,
        });
        return product ? { status: 'already_saved', product } : { status: 'gone' };
      }
      if (draft.state !== 'ready') return { status: draft.state };

      if (!(await tx.category.count({ where: { id: categoryId } }))) {
        return { status: 'no_category' };
      }
      // The press itself is the wish to create, so only cards can stand in its way.
      const decision: Decision = await decideByName({
        name,
        confirmation,
        locale,
        userId,
        db: tx,
      });
      if (decision.action === 'use') {
        return { status: 'choice', reason: 'exact', cards: [decision.card] };
      }
      if (decision.action === 'choose') {
        return { status: 'choice', reason: decision.reason, cards: decision.cards };
      }

      if (user.role !== 'ADMIN') {
        // The present counter of private products, as `createProductFromDraft` keeps it.
        await tx.user.update({
          where: { id: userId },
          data: { createdProductsCount: { increment: 1 } },
          select: { id: true },
        });
      }
      const nameEs = locale === 'es' ? readSpanishName(name) : null;
      const product = await tx.product.create({
        data: {
          ...productFromDraft({
            nameRu: name,
            nameEn: name,
            categoryId,
            ...(nameEs && { nameEs }),
          }),
          ...savedPicture(personalPicturePath(token)),
          isGlobal: false,
          createdById: userId,
        },
        ...CREATED_PRODUCT,
      });
      await moveDraft(tx, token, product.id);
      await markSaved(tx, token, draft.attemptId);
      return { status: 'saved', product };
    },
    { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 }
  );
}
