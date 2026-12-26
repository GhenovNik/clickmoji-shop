import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  AI_MONTHLY_BUDGET_USD_ENV,
  monthlyBudgetRefusal,
  nextUtcMonthStart,
  parseMonthlyBudgetMicroUsd,
  reserveMonthlyAiBudget,
  settleMonthlyAiBudget,
  startOfUtcMonth,
} from '@/lib/ai-budget';
import { MICRO_USD_PER_USD, ZERO_MICRO_USD } from '@/lib/ai-pricing';
import { aiDailyLimit, reserveAiCall, returnAiCall } from '@/lib/ai-quota';
import type { AiUsedUpCode } from '@/lib/ai-refusal';
import { safeErrorCode, safeErrorName } from '@/lib/log-failure';
import { prisma } from '@/lib/prisma';

// The account of paid picture calls (AGE-2098): every write to `image_ai_calls`, `image_ai_call_place`,
// `personal_emoji_attempts` and the draft is here, and only `runImageAiCall` uses it.
//
// Every step is one transaction in READ COMMITTED (the triggers refuse a higher level) and takes its
// locks in one order: the `users` row, the place, the record, the attempt, the month, the daily counter.

export const PERSONAL_EMOJI_ATTEMPTS_PER_MONTH_ENV = 'PERSONAL_EMOJI_ATTEMPTS_PER_MONTH';
export const PERSONAL_EMOJI_MONTHLY_BUDGET_USD_ENV = 'PERSONAL_EMOJI_MONTHLY_BUDGET_USD';
const DEFAULT_PERSONAL_ATTEMPTS = 10;
const DEFAULT_PERSONAL_SHARE_MICRO_USD = BigInt(6) * MICRO_USD_PER_USD;
export const DRAFT_LIFE_MS = 24 * 60 * 60 * 1000;
/** The CHECK of the tables. */
export const MAX_PERSONAL_EMOJI_BYTES = 307_200;

export type PersonalDraft = {
  name: string;
  source: 'text' | 'photo';
  bytes: Uint8Array<ArrayBuffer>;
};

export type ImageCall = {
  callId: string;
  user: { id: string; role: string | null | undefined; isGuest?: boolean };
  reservedMicroUsd: bigint;
  /** Only for a personal picture: the SHA-256 of everything that the press sent. */
  requestDigest?: string;
};

type Refusal =
  | { reason: 'busy' | 'unavailable' | 'known' | 'off' | 'guest' }
  | { reason: AiUsedUpCode | 'day_used_up'; resetAt: number };

/**
 * `takenAt`: the call holds its place at most since then, by the clock of this process.
 * `now`: the call got its place; the UTC month and day of this moment pay for it.
 */
export type Taking =
  | { taken: true; takenAt: number; now: Date }
  /**
   * `inDoubt`: the transaction that has inserted the call. Neither its commit nor the taking back was
   * confirmed, so the call may stay open until its place expires. `isOpenCallOf` tells.
   */
  | ({ taken: false; inDoubt?: string } & Refusal);

export type ImageCallEnd =
  | { state: 'cancelled' }
  | { state: 'settled'; costMicroUsd: bigint; billed: boolean; draft?: PersonalDraft }
  | { state: 'unknown'; draft?: PersonalDraft };

/** Undoes everything that the taking has written. */
class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.reason);
  }
}

const logStep = (code: string, error: unknown) =>
  console.error(code, { errorName: safeErrorName(error), code: safeErrorCode(error) });

function accounting<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      // The commands of docs/ops.md lock this table and then change the place. Without this line a
      // call that holds the place and still needs the month would wait for them in a circle.
      await tx.$executeRaw`LOCK TABLE ai_monthly_budgets IN ROW EXCLUSIVE MODE`;
      return work(tx);
    },
    { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 }
  );
}

/** The two settings of personal pictures; null when one of them cannot be read. */
function personalLimits(): { attempts: number; shareMicroUsd: bigint } | null {
  const text = process.env[PERSONAL_EMOJI_ATTEMPTS_PER_MONTH_ENV]?.trim() ?? '';
  const attempts = text === '' ? DEFAULT_PERSONAL_ATTEMPTS : Number(text);
  const share = parseMonthlyBudgetMicroUsd(
    PERSONAL_EMOJI_MONTHLY_BUDGET_USD_ENV,
    DEFAULT_PERSONAL_SHARE_MICRO_USD
  );
  // A number that is not held exactly would be another limit, or none at all.
  const rejected = !(/^\d*$/.test(text) && Number.isSafeInteger(attempts))
    ? PERSONAL_EMOJI_ATTEMPTS_PER_MONTH_ENV
    : !share.ok
      ? PERSONAL_EMOJI_MONTHLY_BUDGET_USD_ENV
      : null;
  if (rejected || !share.ok) {
    console.error('Personal pictures configuration rejected:', { env: rejected });
    return null;
  }
  return { attempts, shareMicroUsd: share.limitMicroUsd };
}

/**
 * Takes everything that one picture call needs, or nothing: the place for two minutes, a row of the
 * record, the reservation of the month, one daily unit and, for a personal picture, one attempt.
 */
export async function takeImageCall(call: ImageCall): Promise<Taking> {
  const refuse = (refusal: Refusal): Taking => ({ taken: false, ...refusal });
  const budget = parseMonthlyBudgetMicroUsd();
  if (!budget.ok) {
    console.error('Monthly AI budget configuration rejected:', {
      code: budget.code,
      env: AI_MONTHLY_BUDGET_USD_ENV,
    });
    return refuse({ reason: 'unavailable' });
  }
  if (aiDailyLimit(call.user.role, call.user.isGuest) === 0) {
    return refuse({ reason: call.user.isGuest ? 'guest' : 'off' });
  }
  const personal = call.requestDigest === undefined ? undefined : personalLimits();
  if (personal === null) return refuse({ reason: 'unavailable' });
  if (personal && (personal.attempts === 0 || personal.shareMicroUsd === ZERO_MICRO_USD)) {
    return refuse({ reason: 'off' });
  }

  try {
    // On its own, so the record of the dead call stays also when this one is refused.
    await recordExpiredCall();
  } catch {
    return refuse({ reason: 'unavailable' });
  }

  const takenAt = Date.now();
  let now = new Date(takenAt);
  let insertedBy: string | undefined;
  try {
    await accounting(async (tx) => {
      insertedBy = undefined;
      const place = await lockForTaking(tx, call.user.id);
      // Only now: the wait for the place may pass midnight. Each try of the transaction reads it anew.
      now = new Date();
      const usedUp = await findUsedUp(tx, call, now, budget.limitMicroUsd, personal);
      if (usedUp) throw new Refused(usedUp);
      if (!place.free) throw new Refused({ reason: 'busy' });
      if (await tx.imageAiCall.count({ where: { callId: call.callId } })) {
        throw new Refused({ reason: 'known' });
      }
      await insertCall(tx, call, now, (writtenBy) => (insertedBy = writtenBy));
      await takeMoneyAndUnit(tx, call, now);
    });
    return { taken: true, takenAt, now };
  } catch (error) {
    if (error instanceof Refused) {
      if (error.refusal.reason === 'personal_share_used_up') console.warn('personal_share_used_up');
      return refuse(error.refusal);
    }
    logStep('image_call_not_taken', error);
    // Perhaps only the answer to the commit was lost. Nothing is sent, so the call is taken back; the
    // transaction that inserted it is compared, because a second press may have come with the same id.
    let inDoubt: string | undefined;
    if (insertedBy !== undefined) {
      const unitOf = { userId: call.user.id, now };
      try {
        await endImageCall(call.callId, { state: 'cancelled' }, { insertedBy, unitOf });
      } catch {
        inDoubt = insertedBy;
      }
    }
    return { ...refuse({ reason: 'unavailable' }), ...(inDoubt !== undefined && { inDoubt }) };
  }
}

/** Whether the open call with this id is the one that this transaction has inserted. */
export async function isOpenCallOf(callId: string, insertedBy: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM image_ai_calls
    WHERE "callId" = ${callId} AND state = 'open' AND xmin::text = ${insertedBy}`;
  return rows.length > 0;
}

async function lockForTaking(tx: Prisma.TransactionClient, userId: string) {
  const users = await tx.$queryRaw<unknown[]>`
    SELECT id FROM users WHERE id = ${userId} FOR KEY SHARE`;
  if (users.length === 0) throw new Refused({ reason: 'unavailable' });
  const [place] = await tx.$queryRaw<Array<{ here: boolean; accepted: boolean; empty: boolean }>>`
    SELECT "openedFor" IS NOT DISTINCT FROM ai_database_identity() AS "here",
           COALESCE("acceptFrom" <= clock_timestamp() AT TIME ZONE 'UTC', false) AS "accepted",
           "callId" IS NULL AS "empty"
    FROM image_ai_call_place WHERE id = 1 FOR UPDATE`;
  // No row, or a copy of the database in which paid AI is not allowed: waiting does not help.
  if (!place?.here) throw new Refused({ reason: 'unavailable' });
  return { free: place.accepted && place.empty };
}

/**
 * What the forms of personal pictures tell before a press; it takes and changes nothing. Null: there
 * are none for this account now, or a setting cannot be read.
 */
export async function personalAllowance(
  user: ImageCall['user'],
  reservedMicroUsd: bigint
): Promise<{
  attempts: { limit: number; left: number };
  usedUp: { reason: AiUsedUpCode; resetAt: number } | null;
} | null> {
  const budget = parseMonthlyBudgetMicroUsd();
  const personal = personalLimits();
  if (!budget.ok || !personal || !personal.attempts || personal.shareMicroUsd === ZERO_MICRO_USD) {
    return null;
  }
  if (aiDailyLimit(user.role, user.isGuest) === 0) return null;
  const now = new Date();
  const call = { callId: '', user, reservedMicroUsd };
  let usedUp = await findUsedUp(prisma, call, now, budget.limitMicroUsd, personal);
  const used = await countedAttempts(prisma, user.id, startOfUtcMonth(now));
  const resetAt = nextUtcMonthStart(now).getTime();
  if (used >= personal.attempts) usedUp ??= { reason: 'personal_attempts_used_up', resetAt };
  return {
    attempts: { limit: personal.attempts, left: Math.max(personal.attempts - used, 0) },
    usedUp,
  };
}

const countedAttempts = (tx: Prisma.TransactionClient, userId: string, monthStart: Date) =>
  tx.personalEmojiAttempt.count({
    where: { userId, monthStart, outcome: { in: ['stored', 'failed'] } },
  });

/** What waiting cannot change before the new month. An open call is not counted: it may cost less. */
async function findUsedUp(
  tx: Prisma.TransactionClient,
  { user, reservedMicroUsd }: ImageCall,
  now: Date,
  limitMicroUsd: bigint,
  personal: { attempts: number; shareMicroUsd: bigint } | undefined
): Promise<{ reason: AiUsedUpCode; resetAt: number } | null> {
  const monthStart = startOfUtcMonth(now);
  const resetAt = nextUtcMonthStart(now).getTime();
  if (personal) {
    const share = await tx.imageAiCall.aggregate({
      where: { monthStart, kind: 'personal' },
      _sum: { recordedMicroUsd: true },
    });
    const recorded = share._sum.recordedMicroUsd ?? ZERO_MICRO_USD;
    if (recorded + reservedMicroUsd > personal.shareMicroUsd) {
      return { reason: 'personal_share_used_up', resetAt };
    }
    const attempts = await countedAttempts(tx, user.id, monthStart);
    if (attempts >= personal.attempts) return { reason: 'personal_attempts_used_up', resetAt };
  }
  const month = await monthlyBudgetRefusal(tx, {
    monthStart,
    ceilingMicroUsd: reservedMicroUsd,
    limitMicroUsd,
  });
  return month === 'exhausted' ? { reason: 'ai_month_used_up', resetAt } : null;
}

// At most one call is open, and it holds the place. So a free place means that no row of the share and
// no attempt is open, and what `findUsedUp` has counted is all there is.
async function insertCall(
  tx: Prisma.TransactionClient,
  { callId, user, reservedMicroUsd, requestDigest }: ImageCall,
  now: Date,
  inserted: (writtenBy: string) => void
) {
  const monthStart = startOfUtcMonth(now);
  const kind = requestDigest === undefined ? 'other' : 'personal';
  await tx.$executeRaw`
    UPDATE image_ai_call_place
    SET "callId" = ${callId},
        "expiresAt" = clock_timestamp() AT TIME ZONE 'UTC' + interval '2 minutes',
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE id = 1`;
  const [row] = await tx.$queryRaw<Array<{ writtenBy: string }>>`
    INSERT INTO image_ai_calls
      ("callId", "number", "monthStart", "kind", "reservedMicroUsd", "state", "ownerHash", "createdAt")
    SELECT ${callId}, COALESCE(max("number"), 0) + 1, ${monthStart}, ${kind}, ${reservedMicroUsd}, 'open',
           CASE WHEN ${kind} = 'personal' THEN image_ai_owner_hash(${user.id}) END,
           clock_timestamp() AT TIME ZONE 'UTC'
    FROM image_ai_calls
    RETURNING xmin::text AS "writtenBy"`;
  inserted(row.writtenBy);
  if (requestDigest !== undefined) {
    await tx.personalEmojiAttempt.create({
      data: { id: callId, userId: user.id, requestDigest, monthStart, outcome: 'running' },
    });
  }
}

async function takeMoneyAndUnit(
  tx: Prisma.TransactionClient,
  { user, reservedMicroUsd }: ImageCall,
  now: Date
) {
  const month = await reserveMonthlyAiBudget({ ceilingMicroUsd: reservedMicroUsd, now, db: tx });
  if (!month.allowed) {
    throw new Refused(
      month.reason === 'exhausted'
        ? { reason: 'ai_month_used_up', resetAt: month.resetAt }
        : { reason: month.reason === 'busy' ? 'busy' : 'unavailable' }
    );
  }
  const day = await reserveAiCall({ userId: user.id, role: user.role, now, db: tx });
  if (!day.allowed) throw new Refused({ reason: 'day_used_up', resetAt: day.resetAt });
}

/** Records the call whose two minutes are over as unknown, in full, and frees the place. */
export async function recordExpiredCall(): Promise<void> {
  const [expired] = await prisma.$queryRaw<Array<{ callId: string }>>`
    SELECT "callId" FROM image_ai_call_place
    WHERE id = 1 AND "expiresAt" <= clock_timestamp() AT TIME ZONE 'UTC'`;
  if (!expired) return;
  const ended = await endImageCall(expired.callId, { state: 'unknown' }, { onlyExpired: true });
  if (ended === 'recorded') console.warn('image_call_expired');
}

type EndConditions = {
  /** Only while this call holds the place and its term is over. */
  onlyExpired?: boolean;
  /** Only the row that this transaction has inserted. */
  insertedBy?: string;
  /**
   * Whose daily unit goes back with the call: only when `beforeOperation` or a too long wait before
   * the sending has ended it. An operation that fails before the sending, as without a key, keeps it.
   */
  unitOf?: { userId: string; now: Date };
};

/**
 * Ends a call by its id, whoever holds the place now: `recorded` when this step closed the open row,
 * `late` when the row had been closed before. Then only a higher proven cost adds its difference.
 *
 * When the database does not answer, the same step is repeated once: the row tells whether the first
 * try was committed. If the second one fails too, the place expires and the reservation stays.
 */
export async function endImageCall(
  callId: string,
  end: ImageCallEnd,
  conditions: EndConditions = {}
): Promise<'recorded' | 'late' | 'nothing'> {
  let closed: { by: string } | undefined;
  const step = () =>
    accounting(async (tx) => {
      const { state } = end;
      // The owner first: a deletion of the account holds this row and then wants the record.
      const [owner] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT u.id FROM users u JOIN personal_emoji_attempts a ON a."userId" = u.id
        WHERE a.id = ${callId} FOR KEY SHARE OF u`;
      const [place] = await tx.$queryRaw<Array<{ mine: boolean; expired: boolean }>>`
        SELECT "callId" IS NOT DISTINCT FROM ${callId} AS "mine",
               COALESCE("expiresAt" <= clock_timestamp() AT TIME ZONE 'UTC', false) AS "expired"
        FROM image_ai_call_place WHERE id = 1 FOR UPDATE`;
      if (conditions.onlyExpired && !(place?.mine && place.expired)) return 'nothing';
      const [row] = await tx.$queryRaw<
        Array<{
          state: string;
          monthStart: Date;
          reserved: bigint;
          recorded: bigint | null;
          writtenBy: string;
        }>
      >`
        SELECT state, "monthStart", "reservedMicroUsd" AS "reserved", "recordedMicroUsd" AS "recorded",
               xmin::text AS "writtenBy"
        FROM image_ai_calls WHERE "callId" = ${callId} FOR UPDATE`;
      if (!row) return 'nothing';
      if (closed && row.writtenBy === closed.by) return 'recorded';
      if (conditions.insertedBy !== undefined && row.writtenBy !== conditions.insertedBy) {
        return 'nothing';
      }

      if (row.state !== 'open') {
        const recorded = row.recorded ?? ZERO_MICRO_USD;
        if (row.state !== 'cancelled' && state === 'settled' && end.costMicroUsd > recorded) {
          await tx.$executeRaw`
            UPDATE image_ai_calls SET state = 'settled', "recordedMicroUsd" = ${end.costMicroUsd}
            WHERE "callId" = ${callId}`;
          await settleMonthlyAiBudget({
            monthStart: row.monthStart,
            ceilingMicroUsd: ZERO_MICRO_USD,
            actualMicroUsd: end.costMicroUsd - recorded,
            db: tx,
          });
        }
        return 'late';
      }

      const cost =
        state === 'settled'
          ? end.costMicroUsd
          : state === 'unknown'
            ? row.reserved
            : ZERO_MICRO_USD;
      const [written] = await tx.$queryRaw<Array<{ by: string }>>`
        UPDATE image_ai_calls
        SET state = ${state}, "recordedMicroUsd" = ${cost},
            "finishedAt" = clock_timestamp() AT TIME ZONE 'UTC'
        WHERE "callId" = ${callId}
        RETURNING xmin::text AS "by"`;
      closed = written;
      if (owner) await endAttempt(tx, callId, owner.id, end);
      await settleMonthlyAiBudget({
        monthStart: row.monthStart,
        ceilingMicroUsd: row.reserved,
        actualMicroUsd: cost,
        db: tx,
      });
      if (conditions.unitOf) await returnAiCall(conditions.unitOf, tx);
      if (place?.mine) {
        await tx.$executeRaw`
          UPDATE image_ai_call_place
          SET "callId" = NULL, "expiresAt" = NULL,
              "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
          WHERE id = 1`;
      }
      return 'recorded';
    });

  try {
    return await step();
  } catch {
    try {
      return await step();
    } catch (error) {
      logStep('image_call_not_recorded', error);
      throw error;
    }
  }
}

async function endAttempt(
  tx: Prisma.TransactionClient,
  callId: string,
  userId: string,
  end: ImageCallEnd
) {
  const finishedAt = new Date();
  const draft = end.state === 'cancelled' ? undefined : end.draft;
  const notBilled = end.state === 'cancelled' || (end.state === 'settled' && !end.billed);
  const token = draft ? randomBytes(32).toString('base64url') : null;
  await tx.personalEmojiAttempt.update({
    where: { id: callId },
    data: {
      outcome: draft ? 'stored' : notBilled ? 'not_billed' : 'failed',
      finishedAt,
      token,
    },
  });
  if (draft && token) {
    const values = {
      ...draft,
      token,
      createdAt: finishedAt,
      expiresAt: new Date(finishedAt.getTime() + DRAFT_LIFE_MS),
    };
    await tx.personalEmojiDraft.upsert({
      where: { userId },
      create: { userId, ...values },
      update: values,
    });
  }
}
