import { NextResponse } from 'next/server';
import type { Locale } from '@/i18n/config';
import { getServerTranslator } from '@/lib/auth-security';

/** The code of the answer «busy, try again a little later»: waiting helps. */
export const AI_BUSY_CODE = 'ai_busy';

/** The codes of the answers that waiting cannot change before the new month. */
export type AiUsedUpCode =
  'ai_month_used_up' | 'personal_share_used_up' | 'personal_attempts_used_up';

const USED_UP_TEXT = {
  ai_month_used_up: 'api.aiQuota.monthlyUsedUp',
  personal_share_used_up: 'api.aiQuota.shareUsedUp',
  personal_attempts_used_up: 'api.aiQuota.attemptsUsedUp',
} as const;

const retryAfterSeconds = (resetAt: number) =>
  String(Math.max(Math.ceil((resetAt - Date.now()) / 1000), 1));

export function aiBusyResponse(locale: Locale): Response {
  return NextResponse.json(
    { error: getServerTranslator(locale)('api.aiQuota.busy'), code: AI_BUSY_CODE },
    { status: 503, headers: { 'Retry-After': '30' } }
  );
}

export function usedUpText(locale: Locale, code: AiUsedUpCode, resetAt: number): string {
  const date = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(resetAt);
  return getServerTranslator(locale)(USED_UP_TEXT[code], { date });
}

/** Used up until `resetAt`, the first moment of the next UTC month; the text names that day. */
export function aiUsedUpResponse(locale: Locale, code: AiUsedUpCode, resetAt: number): Response {
  return NextResponse.json(
    { error: usedUpText(locale, code, resetAt), code },
    { status: 503, headers: { 'Retry-After': retryAfterSeconds(resetAt) } }
  );
}

export function aiUnavailableResponse(locale: Locale): Response {
  return NextResponse.json(
    { error: getServerTranslator(locale)('api.aiQuota.unavailable') },
    { status: 503 }
  );
}

export function aiDayUsedUpResponse(locale: Locale, resetAt: number): Response {
  return NextResponse.json(
    { error: getServerTranslator(locale)('api.aiQuota.exhausted') },
    { status: 429, headers: { 'Retry-After': retryAfterSeconds(resetAt) } }
  );
}
