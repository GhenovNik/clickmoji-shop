import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getServerTranslator } from '@/lib/auth-security';
import type { Locale } from '@/i18n/config';
import {
  AI_MONTHLY_BUDGET_USD_ENV,
  parseMonthlyBudgetMicroUsd,
  reconcileMonthlyAiBudget,
  reserveMonthlyAiBudget,
} from '@/lib/ai-budget';
import {
  estimateImageCallCeilingMicroUsd,
  estimateTextCallCeilingMicroUsd,
} from '@/lib/ai-pricing';
import { getActiveAiQuotaContext, type MonthlyReservationHandle } from '@/lib/ai-quota-context';
import { AiCostUnboundedError } from '@/lib/services/emoji-errors';
import { aiBusyResponse, aiDayUsedUpResponse, aiUsedUpResponse } from '@/lib/ai-refusal';
import { textAiErrorCode } from '@/lib/services/text-ai-errors';

// Daily budget of paid AI calls per user, kept in PostgreSQL so that every server instance
// shares it, plus a shared persistent monthly monetary cap across all users and instances.
// The hourly `checkRateLimit` limits stay in front of it; without Upstash they are
// counted per instance and reset on a cold start, so on their own they do not bound spend.
//
// A text unit is one successful logical operation (including retries/fallback and parsing);
// text-ai-call compensates failed operations. Images keep one unit per paid attempt. The daily
// window is the UTC calendar day; the monthly monetary window is the UTC calendar month.
// Routes that take units:
// - POST /api/lists/import-text: 1 (text analysis)
// - POST /api/products/smart-create: 1 (text analysis) + 1 (custom image, only when needed)
// - POST /api/emoji/generate (admin): 1 (image)
// - POST /api/products/bulk-import (admin): 1 (text analysis of the whole batch)
//
// Limit per role, read on every request:
// - GUEST (User.isGuest): always 0 (paid AI is off for guest accounts to prevent churn bypass)
// - AI_DAILY_CALLS_PER_USER for USER, AI_DAILY_CALLS_PER_ADMIN for ADMIN
// - unset, empty or not a plain non-negative integer that a number holds exactly: the default (30 / 300)
// - 0: paid AI is off for that role (403, no provider call)
// - N > 0: at most N units per UTC day (429 with Retry-After once used up)

export const AI_DAILY_CALLS_DEFAULTS = { USER: 30, ADMIN: 300, GUEST: 0 } as const;

const DAY_MS = 24 * 60 * 60 * 1000;

type Role = string | null | undefined;

export type AiQuotaDecision =
  | { allowed: true; used: number; limit: number }
  | { allowed: false; limit: number; resetAt: number };

export function aiDailyLimit(role: Role, isGuest = false): number {
  if (isGuest) return AI_DAILY_CALLS_DEFAULTS.GUEST;
  const isAdmin = role === 'ADMIN';
  const raw = isAdmin ? process.env.AI_DAILY_CALLS_PER_ADMIN : process.env.AI_DAILY_CALLS_PER_USER;
  const value = raw?.trim() ?? '';
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return isAdmin ? AI_DAILY_CALLS_DEFAULTS.ADMIN : AI_DAILY_CALLS_DEFAULTS.USER;
}

function startOfUtcDay(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Atomically takes one unit of today's budget. The conditional upsert never lets concurrent
 * requests push the counter past the limit: a denied request leaves the counter unchanged.
 */
export async function reserveAiCall({
  userId,
  role,
  isGuest = false,
  now = new Date(),
  db = prisma,
}: {
  userId: string;
  role: Role;
  isGuest?: boolean;
  now?: Date;
  db?: Pick<typeof prisma, '$queryRaw'>;
}): Promise<AiQuotaDecision> {
  const limit = aiDailyLimit(role, isGuest);
  const windowStart = startOfUtcDay(now);
  const resetAt = windowStart.getTime() + DAY_MS;

  if (limit === 0) return { allowed: false, limit, resetAt };

  const rows = await db.$queryRaw<Array<{ count: number }>>`
    INSERT INTO ai_usage_counters ("userId", "windowStart", "count", "updatedAt")
    VALUES (${userId}, ${windowStart}, 1, NOW())
    ON CONFLICT ("userId", "windowStart") DO UPDATE
      SET "count" = ai_usage_counters."count" + 1, "updatedAt" = NOW()
      WHERE ai_usage_counters."count" < ${limit}::bigint
    RETURNING "count"`;

  if (rows.length === 0) return { allowed: false, limit, resetAt };
  return { allowed: true, used: Number(rows[0].count), limit };
}

/** Gives back one unit of the day of `now`. */
export async function returnAiCall(
  { userId, now }: { userId: string; now: Date },
  db: Pick<typeof prisma, '$executeRaw'> = prisma
): Promise<void> {
  await db.$executeRaw`
    UPDATE ai_usage_counters
    SET "count" = "count" - 1, "updatedAt" = NOW()
    WHERE "userId" = ${userId} AND "windowStart" = ${startOfUtcDay(now)} AND "count" > 0`;
}

/**
 * Route helper: null when the paid call may proceed, otherwise the response to return instead of
 * making it: 403 when paid AI is off for the role, 429 when today's call budget is used up,
 * 503 when the shared monthly monetary cap is used up (with the date of the new month), held by
 * other calls (code `ai_busy`), misconfigured, or cannot be checked (database error, migration not
 * applied). Pictures do not come here: src/lib/image-ai-account.ts takes everything of theirs at once. A route that has already made a paid call may treat a
 * non-null result as "skip the optional next call" instead (smart-create's image), see docs/ai.md.
 */
export async function enforceAiQuota(
  user: { id: string; role: Role; isGuest?: boolean },
  locale: Locale = 'ru',
  now = new Date()
): Promise<Response | null> {
  const t = getServerTranslator(locale);

  // Fail closed on invalid monthly budget configuration before checking or mutating counters.
  const parsedBudget = parseMonthlyBudgetMicroUsd();
  if (!parsedBudget.ok) {
    console.error('Monthly AI budget configuration rejected:', {
      code: parsedBudget.code,
      env: AI_MONTHLY_BUDGET_USD_ENV,
    });
    return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
  }

  const dailyLimit = aiDailyLimit(user.role, Boolean(user.isGuest));
  if (dailyLimit === 0) {
    return NextResponse.json(
      { error: t(user.isGuest ? 'api.aiQuota.guestDisabled' : 'api.aiQuota.disabled') },
      { status: 403 }
    );
  }

  const ctx = getActiveAiQuotaContext();
  let ceilingMicroUsd: bigint;
  try {
    ceilingMicroUsd =
      ctx?.ceilingMicroUsd ??
      (ctx?.kind === 'text'
        ? estimateTextCallCeilingMicroUsd()
        : estimateImageCallCeilingMicroUsd());
  } catch (error) {
    if (error instanceof AiCostUnboundedError) {
      console.error('AI quota check rejected unbounded configuration:', {
        errorClass: 'unbounded_configuration',
        provider: error.provider,
        env: error.env,
      });
      return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
    }
    throw error;
  }

  let monthlyDecision: Awaited<ReturnType<typeof reserveMonthlyAiBudget>>;
  try {
    monthlyDecision = await reserveMonthlyAiBudget({ ceilingMicroUsd, now });
  } catch {
    console.error(
      'AI quota check failed, refusing the paid call:',
      'monthly_budget_reservation_failed'
    );
    return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
  }

  if (!monthlyDecision.allowed) {
    if (monthlyDecision.reason === 'invalid_config') {
      return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
    }
    return monthlyDecision.reason === 'busy'
      ? aiBusyResponse(locale)
      : aiUsedUpResponse(locale, 'ai_month_used_up', monthlyDecision.resetAt);
  }

  let decision: AiQuotaDecision;
  try {
    decision = await reserveAiCall({
      userId: user.id,
      role: user.role,
      isGuest: Boolean(user.isGuest),
      now,
    });
  } catch {
    try {
      await reconcileMonthlyAiBudget({
        monthStart: monthlyDecision.monthStart,
        ceilingMicroUsd,
        actualMicroUsd: BigInt(0),
      });
    } catch {
      console.error(
        'AI quota check failed, refusing the paid call:',
        'monthly_budget_reconciliation_failed'
      );
    }
    console.error('AI quota check failed, refusing the paid call:', 'quota_reservation_failed');
    return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
  }

  if (!decision.allowed) {
    try {
      await reconcileMonthlyAiBudget({
        monthStart: monthlyDecision.monthStart,
        ceilingMicroUsd,
        actualMicroUsd: BigInt(0),
      });
    } catch {
      return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
    }
    if (decision.limit === 0) {
      return NextResponse.json({ error: t('api.aiQuota.disabled') }, { status: 403 });
    }
    return aiDayUsedUpResponse(locale, decision.resetAt);
  }

  if (ctx) {
    ctx.monthlyReservation = {
      monthStart: monthlyDecision.monthStart,
      ceilingMicroUsd,
    };
  }

  return null;
}

/**
 * A last question before a paid operation whose right may end while the reservations wait for the
 * database. It refuses by throwing or by returning the answer of the request.
 */
export type BeforeAiOperation = () => Promise<Response | void>;

/**
 * Asks it after both reservations. After a refusal the provider was not called, so the daily unit
 * goes back once and the month is settled with 0. The refusal stands whatever
 * happens to that accounting: a failure retains the unit or the ceiling, is logged as a code and
 * is not repeated.
 */
export async function confirmReservedAiCall(
  before: BeforeAiOperation,
  { userId, now, monthly }: { userId: string; now: Date; monthly: MonthlyReservationHandle | null }
): Promise<Response | void> {
  let refused = true;
  try {
    const refusal = await before();
    refused = refusal !== undefined;
    return refusal;
  } finally {
    if (refused) {
      try {
        await returnAiCall({ userId, now });
      } catch (error) {
        console.error('Unused AI call: the daily unit was not returned:', textAiErrorCode(error));
      }
      if (monthly) {
        // It logs its own failure.
        await reconcileMonthlyAiBudget({ ...monthly, actualMicroUsd: BigInt(0) }).catch(() => {});
      }
    }
  }
}
