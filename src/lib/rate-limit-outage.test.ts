// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
// The account of a picture call is covered by src/lib/image-ai-call.integration.test.ts.
vi.mock('@/lib/image-ai-account', async () =>
  (await import('@/test/fake-image-account')).ledgerImageAccount()
);
vi.mock('@/lib/prisma', () => ({ prisma: { $queryRaw: query } }));

const login = { key: 'auth:login:ip:client', limit: 1, windowMs: 60_000 };
const hourly = { ...login, key: 'ai:import:user' };
const offline = new TypeError('fetch failed', {
  cause: Object.assign(new Error('private host'), { code: 'ENOTFOUND' }),
});

beforeEach(() => {
  vi.resetModules();
  query.mockReset();
  vi.stubGlobal('clickmojiRedisConfigWarned', undefined);
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('distributed rate limit outages', () => {
  it('warns once across concurrent ENOTFOUND failures and keeps both limits', async () => {
    vi.mocked(fetch).mockRejectedValue(offline);
    const { checkRateLimit } = await import('./auth-security');
    for (const allowed of [true, false]) {
      const results = await Promise.all([checkRateLimit(login), checkRateLimit(hourly)]);
      expect(results.map((result) => result.allowed)).toEqual([allowed, allowed]);
    }
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ENOTFOUND'));
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/private|token|client/);
    expect(console.error).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each(['text', 'image'])('keeps %s AI on PostgreSQL during ENOTFOUND', async (kind) => {
    vi.mocked(fetch).mockRejectedValue(offline);
    vi.stubEnv('AI_DAILY_CALLS_PER_USER', '1');
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '10');
    const balance = [{ reservedMicroUsd: 0, spentMicroUsd: 0 }];
    query
      .mockResolvedValueOnce(balance)
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce(balance);
    const { checkRateLimit } = await import('./auth-security');
    const { runTextAiCall } = await import('./text-ai-call');
    const { runImageAiCall } = await import('./image-ai-call');
    const run = kind === 'text' ? runTextAiCall : runImageAiCall;
    const operation = vi.fn(async () => 'ok');
    expect((await checkRateLimit(hourly)).allowed).toBe(true);
    expect(await run({ id: 'user', role: 'USER' }, 'en', operation)).toBe('ok');
    expect(operation).toHaveBeenCalledOnce();
    expect(query.mock.calls.map(([sql]) => sql.join('?'))).toEqual([
      expect.stringContaining('INSERT INTO ai_monthly_budgets'),
      expect.stringContaining('INSERT INTO ai_usage_counters'),
      expect.stringContaining('UPDATE ai_monthly_budgets'),
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([401, 403])('warns once on HTTP %i but logs every transient error', async (status) => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'EAI_AGAIN' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const { checkRateLimit } = await import('./auth-security');
    for (let i = 0; i < 4; i++) await checkRateLimit(login);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(String(status)));
    expect(console.error).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenNthCalledWith(1, expect.any(String), 'EAI_AGAIN');
    expect(console.error).toHaveBeenNthCalledWith(2, expect.any(String), 'HTTP 503');
  });

  it.each(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'])(
    'warns once and counts in memory without %s',
    async (name) => {
      vi.stubEnv(name, '');
      const { checkRateLimit } = await import('./auth-security');
      expect((await checkRateLimit(login)).allowed).toBe(true);
      expect((await checkRateLimit(login)).allowed).toBe(false);
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.error).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );
});
