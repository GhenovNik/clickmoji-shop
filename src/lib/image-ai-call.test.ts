// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proveImageCallCost } from '@/lib/ai-pricing';
import { TINY_PNG_BASE64 } from '@/test/emoji-image-fixtures';
import type { ImageCall, ImageCallEnd, Taking } from '@/lib/image-ai-account';

// The door without a database: what is taken, sent and recorded. The account itself is tested on
// PostgreSQL in image-ai-call.integration.test.ts, which does not run in CI.
const fake = vi.hoisted(() => ({ google: vi.fn(), take: vi.fn(), end: vi.fn() }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: fake.google };
  },
}));
vi.mock('@/lib/image-ai-account', async () => ({
  ...(await import('@/test/fake-image-account')).openImageAccount,
  takeImageCall: fake.take,
  endImageCall: fake.end,
}));

const { runImageAiCall } = await import('@/lib/image-ai-call');
const { generateEmojiImage } = await import('@/lib/services/emoji-assets');
const { openImageAccount } = await import('@/test/fake-image-account');

const RESERVED = BigInt(1_975_536);
const user = { id: 'anna', role: 'USER' };
const usage = { promptTokenCount: 80, candidatesTokenCount: 1_120, totalTokenCount: 1_200 };
const picture = (usageMetadata?: object) => ({
  candidates: [
    {
      finishReason: 'STOP',
      content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
    },
  ],
  usageMetadata,
});
const personal = (referenceJpeg?: string, beforeOperation?: () => Promise<Response | void>) =>
  runImageAiCall(
    user,
    'en',
    () => generateEmojiImage({ productName: 'quince', personal: true, referenceJpeg }),
    {
      beforeOperation,
      personal: {
        callId: 'press-1',
        requestDigest: 'f'.repeat(64),
        draft: async () => ({ name: 'quince', source: 'text', bytes: new Uint8Array([1]) }),
      },
    }
  );
const taken = () => fake.take.mock.calls.map(([call]) => call as ImageCall);
const ends = () => fake.end.mock.calls.map(([, end]) => end as ImageCallEnd);

beforeEach(() => {
  vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
  vi.stubEnv('AI_PROVIDER', '');
  fake.google.mockReset().mockImplementation(async () => picture(usage));
  fake.take.mockReset().mockImplementation(openImageAccount.takeImageCall);
  fake.end.mockReset().mockImplementation(openImageAccount.endImageCall);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AC-1 a personal picture', () => {
  it.each([
    ['text', undefined],
    ['photo', '/9j/4AAQ'],
  ])('AC-1 by %s uses only 2.1 and reserves the same amount', async (_name, photo) => {
    vi.stubEnv('GOOGLE_IMAGE_MODEL', 'gemini-3.1-flash-image');
    vi.stubEnv('AI_PROVIDER', 'gpt-image');
    await personal(photo);
    expect(taken()).toMatchObject([{ callId: 'press-1', reservedMicroUsd: RESERVED }]);
    expect(fake.google).toHaveBeenCalledTimes(1);
    expect(fake.google.mock.calls[0][0].model).toBe('gemini-nano-banana-2.1');
    expect(fake.google.mock.calls[0][0].config).not.toHaveProperty('maxOutputTokens');
  });
});

describe('AC-3 the end of a call', () => {
  const http = (status: number) => Object.assign(new Error('x'), { status });
  const settled = (costMicroUsd: number, billed: boolean) => ({
    state: 'settled',
    costMicroUsd: BigInt(costMicroUsd),
    billed,
  });
  it.each<[string, unknown, object]>([
    ['a 4xx', http(400), settled(0, false)],
    ['a 5xx', http(503), settled(0, false)],
    ['a status that is not an error', http(302), { state: 'unknown' }],
    ['a broken connection', new TypeError('fetch failed'), { state: 'unknown' }],
    ['a picture', picture(usage), settled(80 * 1.5 + 1_120 * 30, true)],
    ['a picture without a usage report', picture(), { state: 'unknown' }],
    [
      'a usage report without its total and output',
      picture({ promptTokenCount: 80 }),
      { state: 'unknown' },
    ],
    ['a blocked prompt', { promptFeedback: { blockReason: 'SAFETY' } }, settled(0, true)],
    [
      'a blocked prompt with its input',
      { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 80 } },
      settled(120, true),
    ],
    ['no candidates and no reason', {}, { state: 'unknown' }],
  ])('AC-3 %s', async (_name, answer, end) => {
    fake.google.mockImplementation(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    await personal().catch(() => {});
    expect(ends()).toMatchObject([end]);
    expect(fake.google).toHaveBeenCalledTimes(1);
  });

  it('AC-3 a request that left without any report of its end is unknown', () => {
    for (const finished of ['error', 'timeout', 'result'] as const) {
      const recorder = { imageAttempts: [], imageRequestSent: true };
      expect(proveImageCallCost({ recorder, finished })).toEqual({ state: 'unknown' });
    }
  });

  it('AC-3 a missing key: nothing was sent', async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', '');
    await expect(personal()).rejects.toMatchObject({ reason: 'missing-key' });
    expect(ends()).toEqual([{ state: 'cancelled' }]);
    // The unit of the day stays.
    expect(fake.end.mock.calls[0][2]).toBeUndefined();
  });

  it('AC-3 the call is ended after 50 seconds, and a later answer is still recorded', async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<object>();
    fake.google.mockReturnValue(answer.promise);
    const result = personal().catch((error: { kind: string }) => error.kind);
    await vi.advanceTimersByTimeAsync(49_999);
    expect(ends()).toEqual([]);
    expect(fake.google.mock.calls[0][0].config.abortSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe('timeout');
    expect(fake.google.mock.calls[0][0].config.abortSignal.aborted).toBe(true);
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
    answer.resolve(picture(usage));
    vi.useRealTimers();
    await vi.waitFor(() => expect(ends()).toHaveLength(2));
    expect(ends()[1]).toMatchObject({ state: 'settled' });
  });

  it('AC-2 (c) gives out no picture that came after its place', async () => {
    fake.end.mockResolvedValue('late');
    await expect(personal()).rejects.toMatchObject({ kind: 'late' });
  });

  it('gives out no picture whose cost is not written down', async () => {
    fake.end.mockRejectedValue(new Error('no database'));
    await expect(personal()).rejects.toMatchObject({ reason: 'reconciliation_db_error' });
  });
});

describe('AC-2 (e) the last question', () => {
  it('AC-2 (e) gives the unit back after a refusal and does not call Google', async () => {
    const refusal = new Response(null, { status: 404 });
    expect(await personal(undefined, async () => refusal)).toBe(refusal);
    expect(ends()).toEqual([{ state: 'cancelled' }]);
    expect(fake.end.mock.calls[0][2]).toMatchObject({ unitOf: { userId: 'anna' } });
    expect(fake.google).not.toHaveBeenCalled();
  });
});

describe('AC-4 the answers', () => {
  const resetAt = Date.UTC(2027, 0, 1);
  it.each([
    ['en', 'The AI is busy with another request. Please try again a little later.'],
    ['ru', 'AI сейчас занят другим запросом. Попробуйте чуть позже.'],
    ['es', 'La IA está ocupada con otra solicitud. Inténtalo un poco más tarde.'],
  ] as const)('AC-4 «busy» in %s', async (locale, error) => {
    fake.take.mockResolvedValue({ taken: false, reason: 'busy' } satisfies Taking);
    const answer = (await runImageAiCall(user, locale, fake.google)) as Response;
    expect([answer.status, answer.headers.get('Retry-After')]).toEqual([503, '30']);
    expect(await answer.json()).toEqual({ code: 'ai_busy', error });
  });

  it.each([
    ['en', 'January 1'],
    ['ru', '1 января'],
    ['es', '1 de enero'],
  ] as const)('AC-4 «used up» in %s names the day of the new month', async (locale, day) => {
    const texts = new Set<string>();
    for (const reason of [
      'ai_month_used_up',
      'personal_share_used_up',
      'personal_attempts_used_up',
    ] as const) {
      fake.take.mockResolvedValue({ taken: false, reason, resetAt } satisfies Taking);
      const answer = (await runImageAiCall(user, locale, fake.google)) as Response;
      const { code, error } = await answer.json();
      expect([answer.status, code]).toEqual([503, reason]);
      expect(error).toContain(day);
      texts.add(error);
    }
    expect(texts.size).toBe(3);
    expect(fake.google).not.toHaveBeenCalled();
  });
});
