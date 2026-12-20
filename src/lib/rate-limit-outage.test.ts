// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma', () => ({ prisma: { $queryRaw: query } }));

const login = { key: 'auth:login:ip:client', limit: 1, windowMs: 60_000 };
const hourly = { ...login, key: 'ai:import:user' };
const offline = new TypeError('fetch failed', {
  cause: Object.assign(new Error('private host'), { code: 'ENOTFOUND' }),
});

beforeEach(() => {
  vi.resetModules();
  query.mockReset().mockResolvedValue([{ count: 1, reservedMicroUsd: 1, spentMicroUsd: 0 }]);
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

  it('denies a daily reservation on ENOTFOUND even after a memory fallback', async () => {
    vi.mocked(fetch).mockRejectedValue(offline);
    const { checkRateLimit } = await import('./auth-security');
    const { enforceAiQuota } = await import('./ai-quota');
    expect((await checkRateLimit(hourly)).allowed).toBe(true);
    const denied = await enforceAiQuota({ id: 'user', role: 'USER' }, 'en');
    expect(denied?.status).toBe(503);
    expect(query).not.toHaveBeenCalled();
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
  });

  it.each(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'])(
    'warns once and refuses paid AI without %s',
    async (name) => {
      vi.stubEnv(name, '');
      const { checkRateLimit } = await import('./auth-security');
      const { enforceAiQuota } = await import('./ai-quota');
      expect((await checkRateLimit(login)).allowed).toBe(true);
      expect((await checkRateLimit(login)).allowed).toBe(false);
      const denied = await enforceAiQuota({ id: 'user', role: 'USER' }, 'en');
      expect(denied?.status).toBe(503);
      expect(query).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
    }
  );
});
