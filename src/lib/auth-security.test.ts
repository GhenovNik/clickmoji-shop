// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRequestLocale, isValidEmail, rateLimitResponse } from './auth-security';

const withHeaders = (headers: Record<string, string>) =>
  new Request('http://localhost/api/x', { headers });

describe('getRequestLocale', () => {
  it('prefers the saved NEXT_LOCALE cookie', () => {
    expect(
      getRequestLocale(withHeaders({ cookie: 'a=1; NEXT_LOCALE=ru', 'accept-language': 'en' }))
    ).toBe('ru');
  });

  it('falls back to the browser languages, then English', () => {
    expect(getRequestLocale(withHeaders({ 'accept-language': 'ru-RU,ru;q=0.9' }))).toBe('ru');
    expect(getRequestLocale(withHeaders({ cookie: 'NEXT_LOCALE=fr' }))).toBe('en');
    expect(getRequestLocale(withHeaders({}))).toBe('en');
  });
});

describe('rateLimitResponse', () => {
  it('answers 429 in the given language', async () => {
    const response = rateLimitResponse(Date.now() + 30_000, 'en');

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(await response.json()).toEqual({ error: 'Too many attempts. Please try again later.' });
  });

  it('keeps the Russian text for callers without a locale', async () => {
    const response = rateLimitResponse(Date.now() + 1000);
    expect(await response.json()).toEqual({ error: 'Слишком много попыток. Попробуйте позже.' });
  });
});

describe('checkRateLimit', () => {
  it('counts in memory after a short wait when Redis does not answer (AGE-1542)', async () => {
    vi.resetModules();
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const { checkRateLimit } = await import('./auth-security');
    const options = { key: 'silent-redis', limit: 1, windowMs: 60_000 };
    const started = Date.now();
    expect((await checkRateLimit(options)).allowed).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await checkRateLimit(options)).allowed).toBe(false);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});

describe('checkRateLimit with an HTTP 200 answer from Upstash', () => {
  const key = 'auth:register:email:person@example.test';
  const providerText = `ERR provider detail for ${key}`;
  const options = { key, limit: 2, windowMs: 60_000 };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function limiterAnswering(body: string) {
    vi.resetModules();
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', async () => new Response(body, { status: 200 }));
    const { checkRateLimit } = await import('./auth-security');
    return { checkRateLimit, log };
  }

  const incr = { result: 1 };
  const pttl = { result: 60_000 };
  const pexpire = { result: 0 };
  const failed = { error: providerText };

  it.each<[string, unknown]>([
    ['INCR failed', [failed, pttl, pexpire]],
    ['PTTL failed', [incr, failed, pexpire]],
    ['PEXPIRE failed', [incr, pttl, failed]],
    ['an error stands beside a result', [{ ...incr, ...failed }, pttl, pexpire]],
    ['the body is not an array', failed],
    ['the body is null', null],
    ['an answer is missing', [incr, pttl]],
    ['an answer is null', [incr, pttl, null]],
    ['INCR is text', [{ result: '1' }, pttl, pexpire]],
    ['INCR is zero', [{ result: 0 }, pttl, pexpire]],
    ['INCR is a fraction', [{ result: 1.5 }, pttl, pexpire]],
    ['INCR has no result', [{}, pttl, pexpire]],
    ['PTTL is null', [incr, { result: null }, pexpire]],
    ['PEXPIRE has no result', [incr, pttl, {}]],
  ])('counts in memory and logs no key when %s', async (_name, body) => {
    const { checkRateLimit, log } = await limiterAnswering(JSON.stringify(body));

    const allowed = [];
    for (let i = 0; i < 3; i += 1) allowed.push((await checkRateLimit(options)).allowed);

    expect(allowed).toEqual([true, true, false]);
    const logged = log.mock.calls.flat().map(String).join('\n');
    expect(logged).toContain('using memory fallback');
    expect(logged).not.toContain('person@example.test');
    expect(logged).not.toContain('provider detail');
    expect(logged).not.toContain('synthetic-token');
  });

  it('counts in memory and does not quote a body that is not JSON', async () => {
    const { checkRateLimit, log } = await limiterAnswering('person@example.test');
    const allowed = [];
    for (let i = 0; i < 3; i += 1) allowed.push((await checkRateLimit(options)).allowed);
    expect(allowed).toEqual([true, true, false]);
    expect(log.mock.calls.flat().map(String).join('\n')).not.toContain('person@');
  });

  it.each([
    ['first request: no TTL yet, PEXPIRE sets it', 1, -1, 1, true],
    ['last allowed request: PEXPIRE NX leaves the TTL', 2, 30_000, 0, true],
    ['first refused request', 3, 30_000, 0, false],
  ])('uses the Redis counter (%s)', async (_name, count, ttl, expire, allowed) => {
    const { checkRateLimit, log } = await limiterAnswering(
      JSON.stringify([{ result: count }, { result: ttl }, { result: expire }])
    );
    expect(await checkRateLimit(options)).toMatchObject({
      allowed,
      remaining: Math.max(2 - count, 0),
    });
    expect(log).not.toHaveBeenCalled();
  });
});

describe('isValidEmail', () => {
  const ofLength = (length: number) => `${'a'.repeat(length - '@example.com'.length)}@example.com`;

  it.each(['a@b.c', 'user.name+tag@mail.example.com', 'имя@пример.рф', 'a@b..c', 'a@.b.c'])(
    'accepts %s, as before',
    (email) => expect(isValidEmail(email)).toBe(true)
  );

  it.each(['', 'a', 'a@b', '@b.c', 'a@.c', 'a@b.', 'a@b@c.d', 'a b@c.d', 'a@b.c '])(
    'refuses "%s", as before',
    (email) => expect(isValidEmail(email)).toBe(false)
  );

  it('accepts at most 254 characters', () => {
    expect(ofLength(254)).toHaveLength(254);
    expect(isValidEmail(ofLength(254))).toBe(true);
    expect(isValidEmail(ofLength(255))).toBe(false);
  });

  it('refuses a very long hostile string at once', () => {
    const hostile = `!@!.${'!.'.repeat(100_000)}@`;
    const started = performance.now();
    expect(isValidEmail(hostile)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
