import { NextResponse } from 'next/server';
import { createTranslator } from 'next-intl';
import { LOCALE_COOKIE, resolveLocale, type Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';

type RateLimitEntry = {
  count: number;
  resetAt: number;
};

type RateLimitOptions = {
  key: string;
  limit: number;
  windowMs: number;
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const rateLimitStore = new Map<string, RateLimitEntry>();
let lastCleanup = Date.now();
const upstashUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

// Route bundles can load separate copies of this module in the same server instance.
const instance = globalThis as typeof globalThis & { clickmojiRedisConfigWarned?: boolean };

class RedisConfigurationError extends Error {}
class RedisResponseError extends Error {}

function reportRedisFailure(error: unknown, action: string) {
  // Node fetch wraps DNS errors in TypeError.cause. Never print the host or the raw error.
  const causes = [error, (error as Error | null)?.cause];
  const codes = causes.map((reason) => (reason as NodeJS.ErrnoException | null)?.code);
  const dnsFailure =
    codes.includes('ENOTFOUND') ||
    causes.some(
      (reason) =>
        reason instanceof Error &&
        !(reason instanceof SyntaxError) &&
        /\bENOTFOUND\b/.test(reason.message)
    );
  if (error instanceof RedisConfigurationError || dnsFailure) {
    if (instance.clickmojiRedisConfigWarned) return;
    instance.clickmojiRedisConfigWarned = true;
    const reason = error instanceof RedisConfigurationError ? error.message : 'ENOTFOUND';
    console.warn(
      `Upstash Redis configuration error (${reason}): ` +
        'check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. ' +
        'Rate limits fall back to memory; paid AI requires Redis.'
    );
    return;
  }
  const knownCodes = ['EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'];
  const code = knownCodes.find((value) => codes.includes(value));
  const detail = error instanceof RedisResponseError ? error.message : (code ?? 'request failed');
  console.error(action, detail);
}

function cleanupRateLimitStore(now: number) {
  if (now - lastCleanup < 60_000) {
    return;
  }

  for (const [key, entry] of rateLimitStore) {
    if (entry.resetAt <= now) {
      rateLimitStore.delete(key);
    }
  }
  lastCleanup = now;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email);
}

export function getClientIp(request: Request): string {
  const vercelIp = request.headers.get('x-vercel-forwarded-for');
  if (vercelIp?.trim()) {
    return vercelIp.split(',')[0].trim();
  }

  const realIp = request.headers.get('x-real-ip');
  if (realIp?.trim()) {
    return realIp.trim();
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const ips = forwarded.split(',');
    if (ips[0]?.trim()) {
      return ips[0].trim();
    }
  }

  return 'unknown';
}

/**
 * Reads the INCR, PTTL, PEXPIRE answers and throws on anything else. A failed PEXPIRE counts too:
 * without it the key never expires. The messages are logged, so they carry neither the key (it
 * holds an email or an IP) nor the text of Upstash.
 */
function readPipelineCounter(body: unknown): { count: number; ttl: number } {
  if (!Array.isArray(body) || body.length !== 3) {
    throw new RedisResponseError('Upstash rate limit answer is not three command results');
  }
  const answers = body as Array<{ result?: unknown; error?: unknown } | null>;
  if (answers.some((answer) => !answer || answer.error !== undefined)) {
    throw new RedisResponseError('Upstash rate limit command failed');
  }
  const [count, ttl, expirySet] = answers.map((answer) => answer?.result);
  if (
    !Number.isSafeInteger(count) ||
    (count as number) < 1 ||
    !Number.isFinite(ttl) ||
    // 0 is normal: NX leaves the expiry a key already has.
    (expirySet !== 0 && expirySet !== 1)
  ) {
    throw new RedisResponseError('Upstash rate limit answer has unusable values');
  }
  return { count: count as number, ttl: ttl as number };
}

async function upstashPipeline(commands: (string | number)[][]): Promise<unknown> {
  if (!upstashUrl || !upstashToken) {
    throw new RedisConfigurationError('missing REST URL or token');
  }

  const response = await fetch(`${upstashUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${upstashToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
    cache: 'no-store',
    // An address that does not answer must not hold every limited request (AGE-1542).
    signal: AbortSignal.timeout(1000),
  });

  if (response.status === 401 || response.status === 403) {
    throw new RedisConfigurationError(`HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new RedisResponseError(`HTTP ${response.status}`);
  }
  return response.json();
}

// Do not consume an hourly unit or cache a successful check across paid operations.
export async function isAiQuotaRedisAvailable(): Promise<boolean> {
  try {
    const body = await upstashPipeline([['PING']]);
    if (
      !Array.isArray(body) ||
      body.length !== 1 ||
      body[0]?.result !== 'PONG' ||
      body[0].error !== undefined
    ) {
      throw new RedisResponseError('Invalid Redis PING reply');
    }
    return true;
  } catch (error) {
    reportRedisFailure(error, 'Redis unavailable, refusing paid AI');
    return false;
  }
}

async function checkRateLimitUpstash({ key, limit, windowMs }: RateLimitOptions) {
  const body = await upstashPipeline([
    ['INCR', key],
    ['PTTL', key],
    ['PEXPIRE', key, windowMs, 'NX'],
  ]);
  // A pipeline answers HTTP 200 even when one of its commands failed.
  const { count, ttl } = readPipelineCounter(body);
  const now = Date.now();
  const resetAt = now + (ttl > 0 ? ttl : windowMs);

  if (count > limit) {
    return { allowed: false as const, remaining: 0, resetAt };
  }

  return {
    allowed: true as const,
    remaining: Math.max(limit - count, 0),
    resetAt,
  };
}

function checkRateLimitMemory({ key, limit, windowMs }: RateLimitOptions) {
  const now = Date.now();
  cleanupRateLimitStore(now);

  const current = rateLimitStore.get(key);
  if (!current || current.resetAt <= now) {
    const resetAt = now + windowMs;
    rateLimitStore.set(key, { count: 1, resetAt });
    return { allowed: true as const, remaining: limit - 1, resetAt };
  }

  if (current.count >= limit) {
    return { allowed: false as const, remaining: 0, resetAt: current.resetAt };
  }

  current.count += 1;
  rateLimitStore.set(key, current);

  return {
    allowed: true as const,
    remaining: Math.max(limit - current.count, 0),
    resetAt: current.resetAt,
  };
}

/**
 * The language of an API request, resolved exactly like src/i18n/request.ts does for pages
 * (NEXT_LOCALE cookie, then Accept-Language, then English), but from the Request itself so
 * that route handlers stay testable without the Next.js request scope.
 */
export function getRequestLocale(request: Request): Locale {
  return localeFromHeaders(request.headers);
}

/** The same resolution from request headers alone (cookie, then Accept-Language). */
export function localeFromHeaders(headers: Pick<Headers, 'get'>): Locale {
  const saved = (headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${LOCALE_COOKIE}=`))
    ?.slice(LOCALE_COOKIE.length + 1);
  return resolveLocale(saved, headers.get('accept-language'));
}

/** A translator over every namespace for code that runs outside React (routes, emails). */
export function getServerTranslator(locale: Locale) {
  return createTranslator({ locale, messages: messages[locale], timeZone: 'UTC' });
}

export async function checkRateLimit(options: RateLimitOptions) {
  try {
    return await checkRateLimitUpstash(options);
  } catch (error) {
    reportRedisFailure(error, 'Distributed rate limit failed, using memory fallback');
    return checkRateLimitMemory(options);
  }
}

// Callers that do not pass a locale yet keep the Russian text they always got.
export function rateLimitResponse(resetAt: number, locale: Locale = 'ru') {
  const retryAfter = Math.max(Math.ceil((resetAt - Date.now()) / 1000), 1);
  return NextResponse.json(
    { error: getServerTranslator(locale)('api.rateLimited') },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfter),
      },
    }
  );
}
