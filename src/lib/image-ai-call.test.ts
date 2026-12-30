// @vitest-environment node
import type {
  Blob,
  BlockedReason,
  Candidate,
  Content,
  FinishReason,
  GenerateContentResponse,
  GenerateContentResponsePromptFeedback,
  GenerateContentResponseUsageMetadata,
  MediaModality,
  ModalityTokenCount,
  Part,
} from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from 'google-auth-library';
import {
  markImageRequestSent,
  proveImageCallCost,
  resolveImagePricingConfig,
  SUPPORTED_GOOGLE_IMAGE_MODELS,
  TEXT_MODEL_RATES,
  usdPerMillionToMicroUsd,
} from '@/lib/ai-pricing';
import { TINY_PNG_BASE64 } from '@/test/emoji-image-fixtures';
import built from '@/test/google-picture-usage.json';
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
const personal = (
  referenceJpeg?: string,
  beforeOperation?: () => Promise<Response | void>,
  after = async () => {}
) =>
  runImageAiCall(
    user,
    'en',
    () => generateEmojiImage({ productName: 'quince', personal: true, referenceJpeg }),
    {
      beforeOperation,
      personal: {
        callId: 'press-1',
        requestDigest: 'f'.repeat(64),
        draft: async () => {
          await after();
          return { name: 'quince', source: 'text', bytes: new Uint8Array([1]) };
        },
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

describe('Vertex blocked image accounting', () => {
  const block = { promptFeedback: { blockReason: 'SAFETY' } };
  const upperEstimate = 'image_call_vertex_input_upper_estimate';
  function modelReply(answer: object | Promise<object>, status = 200) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status }))
    );
    fake.google.mockImplementation(async ({ config }) => {
      await config.httpOptions.fetch('https://vertex.invalid');
      return answer;
    });
  }
  const pictureCall = (kind: 'ordinary' | 'branded' | 'personal') => {
    if (kind === 'personal') return personal();
    const branded = kind === 'branded';
    return runImageAiCall(
      user,
      'en',
      () => generateEmojiImage({ productName: 'quince', branded }),
      {
        branded,
      }
    );
  };

  beforeEach(() => {
    vi.stubEnv('GOOGLE_AI_ACCESS', 'vertex-adc');
    vi.stubEnv('GCP_PROJECT_ID', 'synthetic-project');
    vi.stubEnv('GOOGLE_IMAGE_MODEL', 'gemini-3.1-flash-lite-image');
    vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockResolvedValue('synthetic-token');
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['ordinary', 1_016],
    ['branded', 6_096],
    ['personal', 9_456],
  ] as const)('settles %s at the input portion only', async (kind, cost) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    modelReply(block);
    await expect(pictureCall(kind)).rejects.toMatchObject({ kind: 'blocked-prompt' });
    expect(ends()).toEqual([
      { state: 'settled', costMicroUsd: BigInt(cost), billed: true, draft: undefined },
    ]);
    expect(warn.mock.calls.filter(([code]) => code === upperEstimate)).toHaveLength(1);
  });

  it.each([
    [
      'usage counts',
      { ...block, usageMetadata: { promptTokenCount: 80, totalTokenCount: 80 } },
      { state: 'settled', costMicroUsd: BigInt(20), billed: true },
    ],
    [
      'traffic type only',
      { ...block, usageMetadata: { trafficType: 'ON_DEMAND' } },
      { state: 'unknown' },
    ],
    [
      'candidate beside the block',
      { ...block, candidates: [{ finishReason: 'SAFETY' }] },
      { state: 'unknown' },
    ],
    [
      'unspecified reason',
      { promptFeedback: { blockReason: 'BLOCKED_REASON_UNSPECIFIED' } },
      { state: 'unknown' },
    ],
    [
      'unrecognized reason',
      { promptFeedback: { blockReason: 'OTHER_UNKNOWN' } },
      { state: 'unknown' },
    ],
    ['empty reply', {}, { state: 'unknown' }],
  ])('keeps the existing proof boundary for %s', async (_label, answer, cost) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    modelReply(answer);
    await pictureCall('ordinary').catch(() => {});
    expect(ends()).toMatchObject([cost]);
    expect(warn).not.toHaveBeenCalledWith(upperEstimate);
  });

  it('does not estimate a blocked prompt from another successful HTTP status', async () => {
    modelReply(block, 201);
    await expect(pictureCall('ordinary')).rejects.toMatchObject({ kind: 'blocked-prompt' });
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
  });

  it('accounts for a late blocked prompt through the existing unknown-first path', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const late = Promise.withResolvers<object>();
    modelReply(late.promise);
    const result = pictureCall('ordinary').catch((error: { kind: string }) => error.kind);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await result).toBe('timeout');
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
    late.resolve(block);
    vi.useRealTimers();
    await vi.waitFor(() => expect(ends()).toHaveLength(3));
    expect(ends().slice(1)).toMatchObject([
      { state: 'unknown' },
      { state: 'settled', costMicroUsd: BigInt(1_016), billed: true },
    ]);
    expect(warn.mock.calls.filter(([code]) => code === upperEstimate)).toHaveLength(1);
  });

  it('cancels the reservation on Vertex login failure before dispatch', async () => {
    vi.mocked(GoogleAuth.prototype.getAccessToken).mockRejectedValue(new Error('synthetic'));
    await expect(pictureCall('ordinary')).rejects.toMatchObject({ reason: 'auth' });
    expect(fake.google).not.toHaveBeenCalled();
    expect(ends()).toEqual([{ state: 'cancelled' }]);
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
      {
        promptFeedback: { blockReason: 'SAFETY' },
        usageMetadata: { promptTokenCount: 80, totalTokenCount: 80 },
      },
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

  it.each([
    ['before the sending', () => {}, { state: 'cancelled' }],
    ['after the sending', markImageRequestSent, { state: 'unknown' }],
  ])('AC-3 an operation that throws at once %s ends its call', async (_name, first, end) => {
    const error = new Error('at once');
    const calling = runImageAiCall(user, 'en', () => {
      first();
      throw error;
    });
    await expect(calling).rejects.toBe(error);
    expect(ends()).toMatchObject([end]);
    // As for a missing key, the unit of the day stays.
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
    await vi.waitFor(() => expect(ends()).toHaveLength(3));
    expect(ends().slice(1)).toMatchObject([{ state: 'unknown' }, { state: 'settled' }]);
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

describe('AC-3 what proves the cost of an answer of Google', () => {
  // The rates of input, text and thinking, and images per million tokens.
  const MODELS = {
    'gemini-nano-banana-2.1': [1.5, 7.5, 30],
    'gemini-3.1-flash-lite-image': [0.25, 1.5, 30],
    'gemini-nano-banana-3': [1.5, 7.5, 30],
    'gemini-3.1-flash-image': [0.5, 3, 60],
  } as const;
  type Model = keyof typeof MODELS;
  const press = (model: Model, after = async () => {}) => {
    if (model === 'gemini-nano-banana-2.1') return personal(undefined, undefined, after);
    const branded = model === 'gemini-nano-banana-3';
    if (!branded) vi.stubEnv('GOOGLE_IMAGE_MODEL', model);
    return runImageAiCall(
      user,
      'en',
      async () => {
        const made = await generateEmojiImage({ productName: 'quince', branded });
        await after();
        return made;
      },
      { branded }
    );
  };

  const image = { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } };
  const text = { text: 'No picture.' };
  const parts =
    (...content: unknown[]) =>
    (usageMetadata?: object) => ({
      candidates: [{ finishReason: 'STOP', content: { parts: content } }],
      usageMetadata,
    });
  const candidates = (...contents: (object[] | undefined)[]) => ({
    candidates: contents.map((content) => ({
      finishReason: 'STOP',
      content: content && { parts: content },
    })),
  });
  const sound = { inlineData: { mimeType: 'audio/wav', data: TINY_PNG_BASE64 } };
  /**
   * Every other field of a part in `@google/genai`. The type makes this list complete: a field that a
   * new version of the package adds fails the typecheck until somebody decides what it proves.
   */
  const OTHER_FIELDS: Record<
    Exclude<keyof Part, 'inlineData' | 'text' | 'thought' | 'thoughtSignature'>,
    unknown
  > = {
    mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
    toolCall: { id: '1' },
    toolResponse: { id: '1' },
    audioTranscription: { text: 'a word' },
    codeExecutionResult: { output: '1' },
    executableCode: { code: '1' },
    fileData: { fileUri: 'x', mimeType: 'image/png' },
    functionCall: { name: 'f' },
    functionResponse: { name: 'f' },
    videoMetadata: { fps: 1 },
    partMetadata: { any: 'thing' },
    mediaProcessing: {},
    speechMetadata: {},
    documentMetadata: {},
    spreadsheetMetadata: {},
    audioMetadata: {},
    imageMetadata: {},
  };
  const nothing = (value: null | undefined) =>
    Object.fromEntries([...Object.keys(OTHER_FIELDS), 'text', 'thought'].map((f) => [f, value]));
  /** Content that is not surely one final picture or one final text: no count can be matched to it. */
  const MIXED: Record<string, unknown[]> = {
    ...Object.fromEntries(
      Object.entries({ ...OTHER_FIELDS, aFieldOfTomorrow: 0 }).flatMap(([field, value]) => [
        [`a picture with ${field} in its part`, [{ ...image, [field]: value }]],
        [`a text with ${field} in its part`, [{ ...text, [field]: value }]],
      ])
    ),
    'a picture with a text in its part': [{ ...image, text: 'extra' }],
    'a picture with an empty text in its part': [{ ...image, text: '' }],
    'a picture with a thought that is no boolean': [{ ...image, thought: 0 }],
    'data of a text type with a text in its part': [
      { inlineData: { mimeType: 'text/plain', data: TINY_PNG_BASE64 }, text: 'extra' },
    ],
    'only an empty text': [{ text: '' }],
    'only a text that is no string': [{ text: 5 }],
    'only a signature': [{ thoughtSignature: 'c2ln' }],
    'a picture whose bytes are no string': [{ inlineData: { mimeType: 'image/png', data: 5 } }],
    'a picture whose bytes are empty': [{ inlineData: { mimeType: 'image/png', data: '' } }],
    'a picture whose type is no string': [{ inlineData: { mimeType: 5, data: TINY_PNG_BASE64 } }],
    'a picture whose data has an unknown field': [{ inlineData: { ...image.inlineData, more: 1 } }],
    'a picture and a part that is null': [image, null],
    'a picture and a part that is a string': [image, 'a part'],
    'only a part that is null': [null],
    'a picture and a text': [text, image],
    'a picture and a thought': [{ ...text, thought: true }, image],
    'a picture and a draft': [{ ...image, thought: true }, image],
    'a picture, a text and a thought': [{ ...text, thought: true }, text, image],
    'a picture and an empty part': [image, {}],
    'a picture and an empty text': [image, { text: '' }],
    'a picture and data that is no image': [image, sound],
    'a picture and image data without bytes': [image, { inlineData: { mimeType: 'image/png' } }],
    'a picture and a file': [image, { fileData: { fileUri: 'x', mimeType: 'image/png' } }],
  };
  const refused = (usageMetadata?: object) => ({
    candidates: [{ finishReason: 'IMAGE_SAFETY' }],
    usageMetadata,
  });
  const blocked = (usageMetadata?: object) => ({
    promptFeedback: { blockReason: 'SAFETY' },
    usageMetadata,
  });
  /** One candidate or more of a shape that the types do not allow. */
  const malformed = (candidates: unknown) => ({
    candidates,
    promptFeedback: { blockReason: 'SAFETY' },
    usageMetadata: report(80, 1120, 1200),
  });
  const details = (...counts: unknown[]) =>
    counts.map((tokenCount) => ({ modality: 'IMAGE', tokenCount }));
  /** Each breakdown of the report with the count that it breaks down. */
  const BREAKDOWNS = {
    promptTokensDetails: 80,
    toolUsePromptTokensDetails: 17,
    candidatesTokensDetails: 1303,
  };
  const brokenDown = (field: string, value: unknown) =>
    parts(image)(report(80, 1303, 1400, { toolUsePromptTokenCount: 17, [field]: value }));
  const report = (
    promptTokenCount?: unknown,
    candidatesTokenCount?: unknown,
    totalTokenCount?: unknown,
    rest: object = {}
  ) => ({ promptTokenCount, candidatesTokenCount, totalTokenCount, ...rest });
  const BIG = Number.MAX_SAFE_INTEGER;

  /** The proven tokens: input, image rate, text rate twice; null when the report proves nothing. */
  type Proven = [input: number, pictures: number, thoughts: number, texts?: number] | null;
  const CASES: Record<string, [answer: object, proven: Proven]> = {
    'a picture': [parts(image)(report(80, 1120, 1200)), [80, 1120, 0]],
    'a picture with thoughts': [
      parts(image)(report(9, 1120, 2057, { thoughtsTokenCount: 928 })),
      [9, 1120, 928],
    ],
    'a picture with every part': [
      parts(image)(
        report(80, 1303, 1500, { thoughtsTokenCount: 100, toolUsePromptTokenCount: 17 })
      ),
      [97, 1303, 100],
    ],
    'a picture above the reservation': [parts(image)(report(80, 70_000, 70_080)), [80, 70_000, 0]],
    'a picture and 0 of 80': [parts(image)(report(80, 0, 80)), null],
    'a picture and 1 of 81': [parts(image)(report(80, 1, 81)), null],
    'a picture without its count': [parts(image)(report(80, undefined, 80)), null],
    'a picture without total and thoughts': [parts(image)(report(80, 1120)), null],
    'a picture and one token less than it has': [parts(image)(report(80, 1119, 1199)), null],
    'two pictures': [parts(image, image)(report(80, 2240, 2320)), [80, 2240, 0]],
    'two pictures and one token less': [parts(image, image)(report(80, 2239, 2319)), null],
    'two candidates with a picture each and the tokens of one': [
      {
        candidates: [
          { finishReason: 'STOP', content: { parts: [image] } },
          { finishReason: 'STOP', content: { parts: [image] } },
        ],
        usageMetadata: report(80, 1120, 1200),
      },
      null,
    ],
    'a total one below the sum': [parts(image)(report(80, 1120, 1199)), null],
    'a total one above the sum': [parts(image)(report(80, 1120, 1201)), null],
    'no prompt count': [parts(image)(report(undefined, 1120, 1200)), null],
    'no prompt count and a total that fits the rest': [
      parts(image)(report(undefined, 1120, 1120)),
      null,
    ],
    'a prompt of 0': [parts(image)(report(0, 1120, 1120)), null],
    'NaN thoughts': [
      parts(image)(report(80, 1120, 1200, { thoughtsTokenCount: Number.NaN })),
      null,
    ],
    'a negative tool count': [
      parts(image)(report(80, 1120, 1200, { toolUsePromptTokenCount: -1 })),
      null,
    ],
    'a fraction': [parts(image)(report(80.5, 1120, 1200.5)), null],
    'a string': [parts(image)(report('80', 1120, 1200)), null],
    'a string among the thoughts': [
      parts(image)(report(80, 1120, 1200, { thoughtsTokenCount: '5' })),
      null,
    ],
    null: [parts(image)(report(80, 1120, 1200, { thoughtsTokenCount: null })), null],
    'a count above the safe integers': [parts(image)(report(80, 2 ** 53, 2 ** 53 + 80)), null],
    'a sum above the safe integers': [parts(image)(report(BIG, 1120, BIG)), null],
    'only thoughts': [parts(image)({ thoughtsTokenCount: 200 }), null],
    'an empty report': [parts(image)({}), null],
    'a report that is no object': [parts(image)('80' as unknown as object), null],
    'only text': [parts(text)(report(80, 20, 100)), [80, 0, 0, 20]],
    'two texts with thoughts': [
      parts(text, text)(report(80, 101, 190, { thoughtsTokenCount: 9 })),
      [80, 0, 9, 101],
    ],
    'only text of 0 tokens': [parts(text)(report(80, 0, 80)), null],
    'only text without its count': [parts(text)(report(80, undefined, 80)), null],
    'only text that is counted as thoughts': [
      parts(text)(report(80, 0, 100, { thoughtsTokenCount: 20 })),
      null,
    ],
    'only a thought': [
      parts({ ...text, thought: true })(report(80, undefined, 100, { thoughtsTokenCount: 20 })),
      null,
    ],
    'only a thought of 0 tokens': [
      parts({ ...text, thought: true })(report(80, undefined, 80)),
      null,
    ],
    'a draft picture that the report leaves out': [
      parts({ ...image, thought: true }, image)(report(8, 318, 698, { thoughtsTokenCount: 372 })),
      null,
    ],
    'a picture with a signature, and no thought': [
      parts({ ...image, thought: false, thoughtSignature: 'c2ln' })(report(80, 1120, 1200)),
      [80, 1120, 0],
    ],
    'two candidates with a picture each': [
      { ...candidates([image], [image]), usageMetadata: report(80, 2240, 2320) },
      [80, 2240, 0],
    ],
    'a picture with a signature and fields that are null': [
      parts({ ...image, ...nothing(null), thoughtSignature: 'c2ln' })(report(80, 1120, 1200)),
      [80, 1120, 0],
    ],
    'a picture with fields that are undefined': [
      parts({ ...image, ...nothing(undefined) })(report(80, 1120, 1200)),
      [80, 1120, 0],
    ],
    'a text with a signature, and no thought': [
      parts({ ...text, inlineData: null, thought: false, thoughtSignature: 'c2ln' })(
        report(80, 20, 100)
      ),
      [80, 0, 0, 20],
    ],
    'a candidate that is null': [malformed([null]), null],
    'a candidate that is a string': [malformed(['a candidate']), null],
    'candidates that are no list': [malformed({}), null],
    'candidates that are no list, without a count': [
      { ...malformed({}), usageMetadata: undefined },
      null,
    ],
    // A picture that Google refuses can come without any part.
    ...Object.fromEntries(
      Object.entries({
        '{}': {},
        '{ role }': { role: 'model' },
        '{ parts: null }': { parts: null },
        '{ role, parts: null }': { role: 'model', parts: null },
      }).flatMap(([shape, content]) => {
        const answer = (usageMetadata?: object) => ({
          candidates: [{ finishReason: 'IMAGE_SAFETY', content }],
          usageMetadata,
        });
        const cases: Record<string, [answer: object, proven: Proven]> = {
          'and no count of candidates': [answer(report(80, undefined, 80)), [80, 0, 0]],
          'and 0 candidates': [answer(report(80, 0, 80)), [80, 0, 0]],
          'and counted candidates': [answer(report(80, 1120, 1200)), [80, 1120, 0]],
          'and a wrong total': [answer(report(80, 0, 81)), null],
          'and no report': [answer(), null],
          'beside a picture': [
            {
              candidates: [{ content: { parts: [image] } }, { content }],
              usageMetadata: report(80, 1120, 1200),
            },
            null,
          ],
        };
        return Object.entries(cases).map(([name, value]) => [
          `a refusal with content ${shape} ${name}`,
          value,
        ]);
      })
    ),
    'content without parts and with an unknown field': [
      malformed([{ content: { role: 'model', other: 1 } }]),
      null,
    ],
    'content whose parts are an empty object': [malformed([{ content: { parts: {} } }]), null],
    'content whose parts are a string': [malformed([{ content: { parts: 'x' } }]), null],
    'content whose parts are no list': [malformed([{ content: { parts: { 0: image } } }]), null],
    'content that is a string': [malformed([{ content: 'a text' }]), null],
    'content with an unknown field': [malformed([{ content: { parts: [image], more: 1 } }]), null],
    'a refused picture whose content is null': [
      {
        candidates: [{ finishReason: 'IMAGE_SAFETY', content: null }],
        usageMetadata: report(80, undefined, 80),
      },
      [80, 0, 0],
    ],
    'a refused picture with an empty list of parts': [
      parts()(report(80, undefined, 280, { thoughtsTokenCount: 200 })),
      [80, 0, 200],
    ],
    ...Object.fromEntries(
      Object.entries(BREAKDOWNS).flatMap(([field, count]) => {
        const cases: Record<string, [value: unknown, proven: boolean]> = {
          'equal to its count': [details(count - 1, 1), true],
          'below its count': [details(count - 1), true],
          'without entries': [[], true],
          'one above its count': [details(count, 1), false],
          'with a negative entry': [details(count, -1), false],
          'with a fraction': [details(0.5), false],
          'with NaN': [details(Number.NaN), false],
          'with a string': [details('1'), false],
          'with an entry without a count': [details(undefined), false],
          'with an entry that is null': [[null], false],
          'that is no list': [{ tokenCount: 1 }, false],
          'that is null': [null, false],
        };
        return Object.entries(cases).map(([name, [value, proven]]) => [
          `${field} ${name}`,
          [brokenDown(field, value), proven ? [97, 1303, 0] : null] as [object, Proven],
        ]);
      })
    ),
    'a breakdown of a count that is left out': [
      parts(image)(report(80, 1120, 1200, { toolUsePromptTokensDetails: details(1) })),
      null,
    ],
    'a blocked prompt with only a breakdown': [
      blocked({ candidatesTokensDetails: details(1120) }),
      null,
    ],
    'a picture and a second candidate without content': [
      { ...candidates([image], undefined), usageMetadata: report(80, 1120, 1200) },
      null,
    ],
    ...Object.fromEntries(
      Object.entries(MIXED).flatMap(([name, content]) => [
        [`${name}, by 80/1120/0/1200`, [parts(...content)(report(80, 1120, 1200)), null]],
        [
          `${name}, with a big rest`,
          [parts(...content)(report(80, 1303, 1816, { thoughtsTokenCount: 433 })), null],
        ],
      ])
    ),
    'a picture and a draft, both counted': [
      parts({ ...image, thought: true }, image)(report(80, 2240, 2320)),
      null,
    ],
    'only a thought, counted as an answer': [
      parts({ ...text, thought: true })(report(80, 20, 100)),
      null,
    ],
    'two pictures and a text': [parts(image, text, image)(report(80, 2300, 2380)), null],
    'only data that is no image': [parts(sound)(report(80, 1120, 1200)), null],
    'only image data without bytes': [
      parts({ inlineData: { mimeType: 'image/png' } })(report(80, 1120, 1200)),
      null,
    ],
    'only an empty part': [parts({})(report(80, 20, 100)), null],
    'a refused picture with its thoughts': [
      refused(report(80, undefined, 280, { thoughtsTokenCount: 200 })),
      [80, 0, 200],
    ],
    'a refused picture whose thoughts are counted twice': [
      refused(report(80, 200, 280, { thoughtsTokenCount: 200 })),
      null,
    ],
    'a blocked prompt without a report': [blocked(), [0, 0, 0]],
    'a blocked prompt with an empty report': [blocked({}), [0, 0, 0]],
    'a blocked prompt with its report': [blocked(report(80, undefined, 80)), [80, 0, 0]],
    'a blocked prompt without its total': [blocked(report(80)), null],
    'a blocked prompt with a wrong total': [blocked(report(80, undefined, 81)), null],
    'a blocked prompt with a malformed count': [blocked(report(Number.NaN)), null],
  };
  const PICTURE: Proven = [80, 1120, 0];
  const named = (entries: Record<string, number>) =>
    Object.entries(entries).map(([modality, tokenCount]) => ({ modality, tokenCount }));
  const pictureWith = (rest: object) => parts(image)(report(80, 1120, 1200, rest));
  const textWith = (rest: object) => parts(text)(report(80, 100, 180, rest));
  const built1303 = (candidatesTokensDetails: object[]) =>
    parts(image)(report(80, 1303, 1816, { thoughtsTokenCount: 433, candidatesTokensDetails }));
  const pictureOf = (candidate: object, content: object = {}, part: object = {}) => ({
    candidates: [
      { content: { parts: [{ ...image, ...part }], role: 'model', ...content }, ...candidate },
    ],
    usageMetadata: report(80, 1120, 1200),
  });
  /** One case of each rule of a contradiction; these run at all three ends. */
  const CONTRADICTIONS: typeof CASES = {
    'a picture whose tokens are all named as text': [
      pictureWith({ candidatesTokensDetails: named({ TEXT: 1120 }) }),
      null,
    ],
    'a text whose tokens are all named as a picture': [
      textWith({ candidatesTokensDetails: named({ IMAGE: 100 }) }),
      null,
    ],
    'a cache of 81 in a prompt of 80': [pictureWith({ cachedContentTokenCount: 81 }), null],
    'a breakdown of 11 of a cache of 10': [
      pictureWith({ cachedContentTokenCount: 10, cacheTokensDetails: named({ TEXT: 11 }) }),
      null,
    ],
    'an initial prompt of 81 in a prompt of 80': [
      pictureWith({ initialPromptTokenCount: 81 }),
      null,
    ],
    'a tier that we do not know': [pictureWith({ serviceTier: 'a tier of tomorrow' }), null],
    'the tier flex': [pictureWith({ serviceTier: 'flex' }), null],
    'the traffic of priority': [pictureWith({ trafficType: 'ON_DEMAND_PRIORITY' }), null],
    'a candidate with an unknown field': [pictureOf({ more: 'content' }), null],
    'a role that is an object': [pictureOf({}, { role: {} }), null],
    'a signature that is an object': [pictureOf({}, {}, { thoughtSignature: {} }), null],
    'a block reason beside a picture': [
      { ...pictureWith({}), promptFeedback: { blockReason: 'SAFETY' } },
      null,
    ],
    'a history of calls': [
      { ...pictureWith({}), automaticFunctionCallingHistory: [{ role: 'model' }] },
      null,
    ],
    'a blocked prompt with a report that is a string': [blocked('80' as unknown as object), null],
    'a picture and feedback that is a string': [{ ...pictureWith({}), promptFeedback: 'x' }, null],
    'a candidate of one token more than the report has': [pictureOf({ tokenCount: 1121 }), null],
    'a block reason that is false beside a picture': [
      { ...pictureWith({}), promptFeedback: { blockReason: false } },
      null,
    ],
    'a prompt token of a modality that we do not know': [
      pictureWith({ promptTokensDetails: [{ modality: 'a modality of tomorrow', tokenCount: 1 }] }),
      null,
    ],
    'a finish reason that we do not know': [pictureOf({ finishReason: 'x' }), null],
    'an index that is a string': [pictureOf({ index: '0' }), null],
    'a version of the model that is a number': [{ ...pictureWith({}), modelVersion: 5 }, null],
    'an answer with an unknown field': [{ ...pictureWith({}), more: 'content' }, null],
    'a picture with a field of the report that we do not know': [
      pictureWith({ aFieldOfTomorrow: { tokens: 5000 }, billedTokens: 1 }),
      PICTURE,
    ],
  };
  Object.assign(CASES, CONTRADICTIONS);

  const MODALITIES: Record<`${MediaModality}` | 'a modality of tomorrow', boolean> = {
    MODALITY_UNSPECIFIED: true,
    TEXT: true,
    IMAGE: true,
    VIDEO: true,
    AUDIO: true,
    DOCUMENT: true,
    'a modality of tomorrow': false,
  };
  /** Whether the reason proves that the prompt was blocked, so that an answer without a report is free. */
  const BLOCK_REASONS: Record<`${BlockedReason}` | 'a reason of tomorrow', boolean> = {
    BLOCKED_REASON_UNSPECIFIED: false,
    SAFETY: true,
    OTHER: true,
    BLOCKLIST: true,
    PROHIBITED_CONTENT: true,
    IMAGE_SAFETY: true,
    MODEL_ARMOR: true,
    JAILBREAK: true,
    'a reason of tomorrow': false,
  };
  /** Known metadata of a candidate, complete by its type: it says nothing about the cost. */
  const METADATA: Record<Exclude<keyof Candidate, 'content'>, unknown> = {
    citationMetadata: { citations: [] },
    finishMessage: 'Done.',
    tokenCount: 1120,
    finishReason: 'STOP',
    groundingMetadata: {},
    avgLogprobs: -0.1,
    index: 0,
    logprobsResult: {},
    safetyRatings: [],
    urlContextMetadata: {},
    continuationToken: 'c2ln',
  };
  /** The other fields of an answer, complete by the type but for its getters, with an ordinary value. */
  const ANSWER: Record<
    Exclude<
      keyof GenerateContentResponse,
      | 'candidates'
      | 'usageMetadata'
      | 'text'
      | 'data'
      | 'functionCalls'
      | 'executableCode'
      | 'codeExecutionResult'
      | 'initialPromptTokenCount'
    >,
    unknown
  > = {
    sdkHttpResponse: { headers: {} },
    createTime: '2026-12-26T00:00:00Z',
    automaticFunctionCallingHistory: [],
    modelVersion: 'a name of a version',
    promptFeedback: { safetyRatings: [], blockReasonMessage: '' },
    responseId: 'x',
    modelStatus: {},
  };
  /**
   * Every field of a report with a wrong value beside an ordinary picture. The type makes the list
   * complete: a field that a new version of the package adds fails the typecheck until it is decided.
   */
  const WRONG: Record<keyof GenerateContentResponseUsageMetadata, unknown> = {
    promptTokenCount: '80',
    candidatesTokenCount: '1120',
    totalTokenCount: '1200',
    thoughtsTokenCount: -1,
    toolUsePromptTokenCount: 0.5,
    cachedContentTokenCount: '1',
    initialPromptTokenCount: Number.NaN,
    promptTokensDetails: {},
    candidatesTokensDetails: {},
    toolUsePromptTokensDetails: {},
    cacheTokensDetails: {},
    serviceTier: 'priority',
    trafficType: 'PROVISIONED_THROUGHPUT',
  };
  /** What a report or a feedback can be instead of an object. */
  const NO_OBJECTS = ['', 'x', 0, 80, false, true, [], [{ totalTokenCount: 0 }]];
  /** The other cases of the same rules; the ordinary end is enough for them. */
  const MORE: typeof CASES = Object.fromEntries<[object, Proven]>([
    ...Object.entries(MODALITIES).flatMap(([modality, listed]): [string, [object, Proven]][] => {
      const candidatesTokensDetails = named({ [modality]: 1 });
      const isImage = modality === 'IMAGE';
      return [
        [
          `a picture without a rest and a token of ${modality}`,
          [pictureWith({ candidatesTokensDetails }), isImage ? PICTURE : null],
        ],
        [
          `a text and a token of ${modality}`,
          [textWith({ candidatesTokensDetails }), modality === 'TEXT' ? [80, 0, 0, 100] : null],
        ],
        [
          `a refusal and a token of ${modality}`,
          [
            refused(report(80, 100, 180, { candidatesTokensDetails })),
            listed ? [80, 100, 0] : null,
          ],
        ],
      ];
    }),
    [
      'a picture and a token without a modality',
      [pictureWith({ candidatesTokensDetails: [{ tokenCount: 1 }] }), null],
    ],
    [
      'a text and a token without a modality',
      [textWith({ candidatesTokensDetails: [{ tokenCount: 1 }] }), null],
    ],
    [
      'a text and no token of a picture',
      [textWith({ candidatesTokensDetails: named({ TEXT: 100, IMAGE: 0 }) }), [80, 0, 0, 100]],
    ],
    ['the built example with IMAGE 1120', [built1303(named({ IMAGE: 1120 })), [80, 1303, 433]]],
    [
      'the built example with TEXT 183 beside',
      [built1303(named({ IMAGE: 1120, TEXT: 183 })), [80, 1303, 433]],
    ],
    ['the built example with TEXT 184', [built1303(named({ TEXT: 184 })), null]],
    [
      'the built example with TEXT 100 and AUDIO 84',
      [built1303(named({ TEXT: 100, AUDIO: 84 })), null],
    ],
    [
      'two pictures and a token of a text',
      [
        parts(
          image,
          image
        )(report(80, 2240, 2320, { candidatesTokensDetails: named({ IMAGE: 1120, TEXT: 1 }) })),
        null,
      ],
    ],
    [
      'a cache below the prompt, at the full rate',
      [
        pictureWith({ cachedContentTokenCount: 10, cacheTokensDetails: named({ TEXT: 9 }) }),
        PICTURE,
      ],
    ],
    [
      'a cache equal to the prompt, at the full rate',
      [
        pictureWith({ cachedContentTokenCount: 80, cacheTokensDetails: named({ TEXT: 80 }) }),
        PICTURE,
      ],
    ],
    [
      'a breakdown of a cache that is left out',
      [pictureWith({ cacheTokensDetails: named({ TEXT: 1 }) }), null],
    ],
    [
      'an initial prompt equal to the prompt',
      [pictureWith({ initialPromptTokenCount: 80 }), PICTURE],
    ],
    ...[
      ...['unspecified', 'standard', 'STANDARD', 'Standard', null, undefined],
      ...['SERVICE_TIER_UNSPECIFIED', 'SERVICE_TIER_STANDARD', 'service_tier_standard'],
    ].map((serviceTier): [string, [object, Proven]] => [
      `the tier ${serviceTier}`,
      [pictureWith({ serviceTier }), PICTURE],
    ]),
    ...[
      ...['priority', 'FLEX', 'Priority', 'SERVICE_TIER_FLEX', 'a tier of tomorrow', 'default'],
      ...['', 'SERVICE_TIER_', 'standard plus', 5, true, {}, ['standard']],
    ].map((serviceTier): [string, [object, Proven]] => [
      `the tier ${JSON.stringify(serviceTier)}`,
      [pictureWith({ serviceTier }), null],
    ]),
    ...['TRAFFIC_TYPE_UNSPECIFIED', 'ON_DEMAND', 'on_demand', null, undefined].map(
      (trafficType): [string, [object, Proven]] => [
        `the traffic ${trafficType}`,
        [pictureWith({ trafficType }), PICTURE],
      ]
    ),
    ...[
      ...['ON_DEMAND_FLEX', 'ON_DEMAND_OFFPEAK', 'PROVISIONED_THROUGHPUT'],
      ...['a traffic of tomorrow', '', 5, {}],
    ].map((trafficType): [string, [object, Proven]] => [
      `the traffic ${JSON.stringify(trafficType)}`,
      [pictureWith({ trafficType }), null],
    ]),
    ...Object.entries(BLOCK_REASONS).map(([blockReason, proven]): [string, [object, Proven]] => [
      `a prompt blocked for ${blockReason}`,
      [{ promptFeedback: { blockReason } }, proven ? [0, 0, 0] : null],
    ]),
    ...['image', 'IMAGE_2'].map((modality): [string, [object, Proven]] => [
      `a picture and a token of ${modality}`,
      [pictureWith({ candidatesTokensDetails: named({ [modality]: 1 }) }), null],
    ]),
    ...['text', 'TEXT_2'].map((modality): [string, [object, Proven]] => [
      `a text and a token of ${modality}`,
      [textWith({ candidatesTokensDetails: named({ [modality]: 1 }) }), null],
    ]),
    ...Object.entries(WRONG).map(([field, value]): [string, [object, Proven]] => [
      `a wrong ${field}`,
      [pictureWith({ [field]: value }), null],
    ]),
    ...Object.entries(ANSWER).map(([field, value]): [string, [object, Proven]] => [
      `an answer with ${field}`,
      [{ ...pictureWith({}), [field]: value }, PICTURE],
    ]),
    [
      'a history that is no list',
      [{ ...pictureWith({}), automaticFunctionCallingHistory: {} }, null],
    ],
    ['a block reason that is no string', [{ promptFeedback: { blockReason: {} } }, null]],
    [
      'a block reason beside a refusal',
      [{ ...refused(report(80, 0, 80)), promptFeedback: { blockReason: 'SAFETY' } }, null],
    ],
    [
      'a blocked prompt with an empty list of candidates',
      [{ ...blocked(), candidates: [] }, [0, 0, 0]],
    ],
    ...Object.entries(METADATA).map(([field, value]): [string, [object, Proven]] => [
      `a candidate with ${field}`,
      [pictureOf({ [field]: value }), PICTURE],
    ]),
    [
      'a refusal with an unknown field of its candidate',
      [
        {
          candidates: [{ finishReason: 'IMAGE_SAFETY', more: 1 }],
          usageMetadata: report(80, 0, 80),
        },
        null,
      ],
    ],
    ...NO_OBJECTS.flatMap((value): [string, [object, Proven]][] => {
      const name = JSON.stringify(value);
      return [
        [`a picture and the report ${name}`, [parts(image)(value as object), null]],
        [`a blocked prompt and the report ${name}`, [blocked(value as object), null]],
        [
          `a picture and the feedback ${name}`,
          [{ ...pictureWith({}), promptFeedback: value }, null],
        ],
        [
          `a prompt without candidates, its report and the feedback ${name}`,
          [{ promptFeedback: value, usageMetadata: report(80, undefined, 80) }, null],
        ],
      ];
    }),
    ['a blocked prompt and the report null', [blocked(null as unknown as object), [0, 0, 0]]],
    ['a picture and the report null', [parts(image)(null as unknown as object), null]],
    ['a picture and the feedback null', [{ ...pictureWith({}), promptFeedback: null }, PICTURE]],
    ...(
      [
        [0, true],
        [1119, true],
        [1120, true],
        [1121, true],
        [1553, true],
        [1554, false],
        [null, true],
        ...['1120', -1, 0.5, Number.NaN, 2 ** 53, {}, [1120]].map((wrong) => [wrong, false]),
      ] as [unknown, boolean][]
    ).map(([tokenCount, proven]): [string, [object, Proven]] => [
      `a candidate of ${JSON.stringify(tokenCount)} tokens (${typeof tokenCount}) beside 1120 and 433 thoughts`,
      [
        {
          ...pictureOf({ tokenCount }),
          usageMetadata: report(80, 1120, 1633, { thoughtsTokenCount: 433 }),
        },
        proven ? [80, 1120, 433] : null,
      ],
    ]),
    ...(
      [
        [[1120, 1120], true],
        [[2240, undefined], true],
        [[1200, 1140], true],
        [[1200, 1141], false],
        [[undefined, 2341], false],
        [[1120, '0'], false],
      ] as [unknown[], boolean][]
    ).map(([tokens, proven]): [string, [object, Proven]] => [
      `two candidates of ${JSON.stringify(tokens)} tokens beside 2240 and 100 thoughts`,
      [
        {
          candidates: tokens.map((tokenCount) => ({ content: { parts: [image] }, tokenCount })),
          usageMetadata: report(80, 2240, 2420, { thoughtsTokenCount: 100 }),
        },
        proven ? [80, 2240, 100] : null,
      ],
    ]),
    ...[100, 101].map((tokenCount): [string, [object, Proven]] => [
      `a text of ${tokenCount} tokens beside 100`,
      [
        {
          candidates: [{ content: { parts: [text] }, tokenCount }],
          usageMetadata: report(80, 100, 180),
        },
        tokenCount === 100 ? [80, 0, 0, 100] : null,
      ],
    ]),
    ...[0, 1].map((tokenCount): [string, [object, Proven]] => [
      `a refusal of ${tokenCount} tokens beside 0`,
      [
        {
          candidates: [{ finishReason: 'IMAGE_SAFETY', tokenCount }],
          usageMetadata: report(80, 0, 80),
        },
        tokenCount === 0 ? [80, 0, 0] : null,
      ],
    ]),
    [
      'a picture of 1120 tokens without a report',
      [{ ...pictureOf({ tokenCount: 1120 }), usageMetadata: undefined }, null],
    ],
    ['a role that is null', [pictureOf({}, { role: null }), PICTURE]],
    ['a role that is a number', [pictureOf({}, { role: 5 }), null]],
    [
      'a refusal with a role that is an object',
      [{ candidates: [{ content: { role: {} } }], usageMetadata: report(80, 0, 80) }, null],
    ],
    [
      'a text with a signature that is a number',
      [parts({ ...text, thoughtSignature: 5 })(report(80, 100, 180)), null],
    ],
  ]);

  /**
   * Every known field against every form of a value. A row puts the value at its place and names each
   * form that is lawful there with what it proves; every form that is not named proves nothing. What an
   * absent field and null mean is always said. The types make the matrix complete: a field that a new
   * version of the package adds has no row and fails the typecheck.
   */
  const FORMS = {
    absent: undefined,
    null: null,
    false: false,
    true: true,
    zero: 0,
    five: 5,
    empty: '',
    text: 'x',
    object: {},
    list: [],
  };
  type Form = keyof typeof FORMS;
  type Row = [
    put: (value: unknown) => unknown,
    lawful: Record<'absent' | 'null', Proven> & Partial<Record<Form, Proven>>,
  ];
  const REFUSAL: Proven = [80, 0, 0];
  const TEXT: Proven = [80, 0, 0, 100];
  /** The answer without the value, the same for an absent field, for null, and for the other lawful forms. */
  const same = (proven: Proven, ...forms: Form[]) =>
    ({
      absent: proven,
      null: proven,
      ...Object.fromEntries(forms.map((form) => [form, proven])),
    }) as Row[1];
  const never = same(null);
  const numeric = (value: unknown) => (typeof value === 'number' ? value : 0);
  const refusalOf = (candidate: unknown) => ({
    candidates: [candidate],
    usageMetadata: report(80, 0, 80),
  });
  const inPart = (part: unknown) => parts(part)(report(80, 1120, 1200));
  const inText = (part: object) => parts({ ...text, ...part })(report(80, 100, 180));
  const inBlob = (field: string) => (value: unknown) =>
    inPart({ inlineData: { ...image.inlineData, [field]: value } });
  const inAnswer = (field: string) => (value: unknown) => ({ ...pictureWith({}), [field]: value });
  const inCandidate = (field: string) => (value: unknown) => pictureOf({ [field]: value });
  const inReport = (field: string) => (value: unknown) => pictureWith({ [field]: value });

  const REPORT_ROWS: Record<keyof GenerateContentResponseUsageMetadata, Row> = {
    // A count that is null proves nothing: only a count that is left out can be 0.
    promptTokenCount: [
      (value) => refused(report(value, 0, numeric(value))),
      { ...never, five: [5, 0, 0] },
    ],
    candidatesTokenCount: [
      (value) => refused(report(80, value, 80 + numeric(value))),
      { absent: REFUSAL, null: null, zero: REFUSAL, five: [80, 5, 0] },
    ],
    totalTokenCount: [(value) => refused(report(5, 0, value)), { ...never, five: [5, 0, 0] }],
    thoughtsTokenCount: [
      (value) =>
        parts(image)(report(80, 1120, 1200 + numeric(value), { thoughtsTokenCount: value })),
      { absent: PICTURE, null: null, zero: PICTURE, five: [80, 1120, 5] },
    ],
    toolUsePromptTokenCount: [
      (value) =>
        parts(image)(report(80, 1120, 1200 + numeric(value), { toolUsePromptTokenCount: value })),
      { absent: PICTURE, null: null, zero: PICTURE, five: [85, 1120, 0] },
    ],
    cachedContentTokenCount: [
      inReport('cachedContentTokenCount'),
      { absent: PICTURE, null: null, zero: PICTURE, five: PICTURE },
    ],
    initialPromptTokenCount: [
      inReport('initialPromptTokenCount'),
      { absent: PICTURE, null: null, zero: PICTURE, five: PICTURE },
    ],
    promptTokensDetails: [
      inReport('promptTokensDetails'),
      { absent: PICTURE, null: null, list: PICTURE },
    ],
    toolUsePromptTokensDetails: [
      inReport('toolUsePromptTokensDetails'),
      { absent: PICTURE, null: null, list: PICTURE },
    ],
    candidatesTokensDetails: [
      inReport('candidatesTokensDetails'),
      { absent: PICTURE, null: null, list: PICTURE },
    ],
    cacheTokensDetails: [
      inReport('cacheTokensDetails'),
      { absent: PICTURE, null: null, list: PICTURE },
    ],
    serviceTier: [inReport('serviceTier'), same(PICTURE)],
    trafficType: [inReport('trafficType'), same(PICTURE)],
  };
  /** A picture whose report has five more tokens of each kind, and one entry in a breakdown of them. */
  const withEntry = (breakdown: string) => (entry: unknown) =>
    parts(image)(
      report(80, 1125, 1210, {
        toolUsePromptTokenCount: 5,
        cachedContentTokenCount: 5,
        [breakdown]: [entry],
      })
    );
  const FIVE_MORE: Proven = [85, 1125, 0];
  const ENTRY_ROWS: Record<keyof ModalityTokenCount, (breakdown: string) => Row> = {
    modality: (breakdown) => [
      (modality) => withEntry(breakdown)({ modality, tokenCount: 5 }),
      same(FIVE_MORE),
    ],
    tokenCount: (breakdown) => [
      (tokenCount) => withEntry(breakdown)({ modality: 'TEXT', tokenCount }),
      { ...never, zero: FIVE_MORE, five: FIVE_MORE },
    ],
  };
  const ANSWER_ROWS: Record<keyof typeof ANSWER | 'candidates' | 'usageMetadata', Row> = {
    candidates: [
      (value) => ({ ...blocked(report(80, undefined, 80)), candidates: value }),
      same(REFUSAL, 'list'),
    ],
    usageMetadata: [(value) => blocked(value as object), same([0, 0, 0], 'object')],
    promptFeedback: [inAnswer('promptFeedback'), same(PICTURE, 'object')],
    automaticFunctionCallingHistory: [
      inAnswer('automaticFunctionCallingHistory'),
      same(PICTURE, 'list'),
    ],
    sdkHttpResponse: [inAnswer('sdkHttpResponse'), same(PICTURE, 'object')],
    modelStatus: [inAnswer('modelStatus'), same(PICTURE, 'object')],
    createTime: [inAnswer('createTime'), same(PICTURE, 'empty', 'text')],
    modelVersion: [inAnswer('modelVersion'), same(PICTURE, 'empty', 'text')],
    responseId: [inAnswer('responseId'), same(PICTURE, 'empty', 'text')],
  };
  const inFeedback = (field: string) => (value: unknown) => ({
    ...pictureWith({}),
    promptFeedback: { [field]: value },
  });
  const FEEDBACK_ROWS: Record<keyof GenerateContentResponsePromptFeedback, Row> = {
    blockReason: [inFeedback('blockReason'), same(PICTURE)],
    blockReasonMessage: [inFeedback('blockReasonMessage'), same(PICTURE, 'empty', 'text')],
    safetyRatings: [inFeedback('safetyRatings'), same(PICTURE, 'list')],
  };
  const CANDIDATE_ROWS: Record<keyof Candidate, Row> = {
    content: [(content) => refusalOf({ content }), same(REFUSAL, 'object')],
    tokenCount: [inCandidate('tokenCount'), same(PICTURE, 'zero', 'five')],
    finishReason: [inCandidate('finishReason'), same(PICTURE)],
    index: [inCandidate('index'), same(PICTURE, 'zero', 'five')],
    avgLogprobs: [inCandidate('avgLogprobs'), same(PICTURE, 'zero', 'five')],
    finishMessage: [inCandidate('finishMessage'), same(PICTURE, 'empty', 'text')],
    continuationToken: [inCandidate('continuationToken'), same(PICTURE, 'empty', 'text')],
    safetyRatings: [inCandidate('safetyRatings'), same(PICTURE, 'list')],
    citationMetadata: [inCandidate('citationMetadata'), same(PICTURE, 'object')],
    groundingMetadata: [inCandidate('groundingMetadata'), same(PICTURE, 'object')],
    logprobsResult: [inCandidate('logprobsResult'), same(PICTURE, 'object')],
    urlContextMetadata: [inCandidate('urlContextMetadata'), same(PICTURE, 'object')],
  };
  const CONTENT_ROWS: Record<keyof Content, Row> = {
    parts: [(value) => refusalOf({ content: { parts: value } }), same(REFUSAL, 'list')],
    role: [(role) => pictureOf({}, { role }), same(PICTURE, 'empty', 'text')],
  };
  const PART_ROWS: Record<keyof Part, Row> = {
    ...(Object.fromEntries(
      Object.keys(OTHER_FIELDS).map((field) => [
        field,
        [(value: unknown) => inPart({ ...image, [field]: value }), same(PICTURE)],
      ])
    ) as Record<keyof typeof OTHER_FIELDS, Row>),
    inlineData: [(inlineData) => inText({ inlineData }), same(TEXT)],
    text: [(value) => inText({ text: value }), { ...never, text: TEXT }],
    thought: [(thought) => inPart({ ...image, thought }), same(PICTURE, 'false')],
    thoughtSignature: [
      (thoughtSignature) => inPart({ ...image, thoughtSignature }),
      same(PICTURE, 'empty', 'text'),
    ],
  };
  const BLOB_ROWS: Record<keyof Blob, Row> = {
    // The picture cannot be read then, but it came and has its price.
    data: [inBlob('data'), { ...never, text: PICTURE }],
    mimeType: [inBlob('mimeType'), never],
    displayName: [inBlob('displayName'), same(PICTURE)],
  };
  const ALL_BREAKDOWNS = [...Object.keys(BREAKDOWNS), 'cacheTokensDetails'];
  type Entry = [field: string, row: Row];
  const rowsOf = (place: string, rows: Record<string, Row>): Entry[] =>
    Object.entries(rows).map(([field, row]) => [`${place}.${field}`, row]);
  const MATRIX: Entry[] = [
    ['answer', [(value) => value, never]],
    ...rowsOf('answer', ANSWER_ROWS),
    ...rowsOf('promptFeedback', FEEDBACK_ROWS),
    [
      'promptFeedback.blockReason without a candidate',
      [
        (blockReason) => ({
          promptFeedback: { blockReason },
          usageMetadata: report(80, undefined, 80),
        }),
        same(REFUSAL),
      ],
    ],
    [
      'promptFeedback.blockReason without a report',
      [(blockReason) => ({ promptFeedback: { blockReason } }), never],
    ],
    [
      'promptFeedback.blockReason beside a refusal',
      [
        (blockReason) => ({
          ...refusalOf({ finishReason: 'IMAGE_SAFETY' }),
          promptFeedback: { blockReason },
        }),
        same(REFUSAL),
      ],
    ],
    [
      'promptFeedback.blockReason beside a picture without a report',
      [(blockReason) => ({ ...parts(image)(), promptFeedback: { blockReason } }), never],
    ],
    ['candidates[]', [refusalOf, { ...never, object: REFUSAL }]],
    ...rowsOf('candidate', CANDIDATE_ROWS),
    ...rowsOf('content', CONTENT_ROWS),
    ['parts[]', [inPart, never]],
    ...rowsOf('part', PART_ROWS),
    ['part.inlineData alone', [(inlineData) => inPart({ inlineData }), never]],
    ['part.text beside a picture', [(value) => inPart({ ...image, text: value }), same(PICTURE)]],
    ...rowsOf('inlineData', BLOB_ROWS),
    ...rowsOf('usageMetadata', REPORT_ROWS),
    ...ALL_BREAKDOWNS.flatMap((breakdown): Entry[] => [
      [`${breakdown}[]`, [withEntry(breakdown), never]],
      ...Object.entries(ENTRY_ROWS).map(([field, row]): Entry => [
        `${breakdown}[].${field}`,
        row(breakdown),
      ]),
    ]),
  ];

  const all = (Object.keys(MODELS) as Model[]).flatMap((model) =>
    Object.keys(CASES).map((name) => [model, name] as const)
  );
  const more = (Object.keys(MODELS) as Model[]).flatMap((model) =>
    Object.keys(MORE).map((name) => [model, name] as const)
  );
  const endOf = (model: Model, proven: Proven) => {
    if (!proven) return { state: 'unknown' };
    const [input, thinking, picture] = MODELS[model];
    const micro =
      Math.ceil(proven[0] * input) +
      Math.ceil(proven[1] * picture) +
      Math.ceil(proven[2] * thinking) +
      Math.ceil((proven[3] ?? 0) * thinking);
    return { state: 'settled', costMicroUsd: BigInt(micro), billed: true };
  };

  it.each(all)('AC-3 %s: %s', async (model, name) => {
    const [answer, proven] = CASES[name];
    fake.google.mockResolvedValue(answer);
    await press(model).catch(() => {});
    expect(fake.google.mock.calls[0][0].model).toBe(model);
    expect(ends()).toMatchObject([endOf(model, proven)]);
  });

  it.each(more)('AC-3 %s agrees with what came: %s', async (model, name) => {
    const [answer, proven] = MORE[name];
    fake.google.mockResolvedValue(answer);
    await press(model).catch(() => {});
    expect(ends()).toMatchObject([endOf(model, proven)]);
  });

  it.each(
    MATRIX.flatMap(([field, [put, lawful]]) =>
      (Object.keys(FORMS) as Form[]).map((form) => {
        const proven = (lawful as Row[1])[form] ?? null;
        return [field, form, proven ? 'proves' : 'does not prove', put, proven] as const;
      })
    )
  )('AC-3 matrix: %s that is %s %s the cost', async (_field, form, _word, put, proven) => {
    const answer = put(FORMS[form]);
    // As it comes over the wire: a field that is undefined is not there.
    fake.google.mockResolvedValue(answer && JSON.parse(JSON.stringify(answer)));
    await press('gemini-nano-banana-2.1').catch(() => {});
    expect(ends()).toMatchObject([endOf('gemini-nano-banana-2.1', proven)]);
  });

  const WRONG_MODALITIES = [false, true, 0, 42, '', 'NOT_A_MODALITY', 'text', {}, [], ['TEXT']];
  const CAME: Record<string, [answer: (usage: object) => object, candidates: number]> = {
    'a picture': [parts(image), 1120],
    'a text': [parts(text), 100],
    'a refusal': [refused, 100],
  };
  it.each(
    ALL_BREAKDOWNS.flatMap((breakdown) =>
      Object.entries(CAME).flatMap(([name, came]) =>
        [0, 5].map((rest) => [breakdown, name, rest, came] as const)
      )
    )
  )(
    'AC-3 a wrong modality in %s of %s with a rest of %s proves nothing',
    async (breakdown, name, rest, [answer, least]) => {
      const candidates = least + rest;
      const pressed = async (modality: unknown) => {
        fake.end.mockClear();
        fake.google.mockResolvedValue(
          answer(
            report(80, candidates, 85 + candidates, {
              toolUsePromptTokenCount: 5,
              cachedContentTokenCount: 5,
              [breakdown]: [{ modality, tokenCount: 5 }],
            })
          )
        );
        await press('gemini-nano-banana-2.1').catch(() => {});
        return ends()[0].state;
      };
      expect(await pressed(name === 'a text' ? 'TEXT' : 'IMAGE')).toBe('settled');
      for (const modality of WRONG_MODALITIES) {
        expect([modality, await pressed(modality)]).toEqual([modality, 'unknown']);
      }
    }
  );

  /** Complete by the type. Each of them is lawful, also those after which no picture is given out. */
  const FINISH_REASONS: Record<`${FinishReason}`, true> = {
    FINISH_REASON_UNSPECIFIED: true,
    STOP: true,
    MAX_TOKENS: true,
    SAFETY: true,
    RECITATION: true,
    LANGUAGE: true,
    OTHER: true,
    BLOCKLIST: true,
    PROHIBITED_CONTENT: true,
    SPII: true,
    MALFORMED_FUNCTION_CALL: true,
    IMAGE_SAFETY: true,
    IMAGE_PROHIBITED_CONTENT: true,
    IMAGE_OTHER: true,
    NO_IMAGE: true,
    IMAGE_RECITATION: true,
    UNEXPECTED_TOOL_CALL: true,
    TOO_MANY_TOOL_CALLS: true,
    MISSING_THOUGHT_SIGNATURE: true,
    MALFORMED_RESPONSE: true,
    ESCALATION: true,
    PUP_LIMITED_DISABLED: true,
    CONTINUATION: true,
    MODEL_ARMOR: true,
  };
  it.each([
    ...Object.keys(FINISH_REASONS).map((finishReason) => ({ finishReason })),
    // JSON of protobuf has these doubles as strings.
    ...['NaN', 'Infinity', '-Infinity'].map((avgLogprobs) => ({ avgLogprobs })),
  ])('AC-3 a picture with the lawful %o has its price', async (field) => {
    fake.google.mockResolvedValue(pictureOf(field));
    await press('gemini-nano-banana-2.1').catch(() => {});
    expect(ends()).toMatchObject([endOf('gemini-nano-banana-2.1', PICTURE)]);
  });

  it.each(all)('AC-3 %s, an error after the answer: %s', async (model, name) => {
    const [answer, proven] = CASES[name];
    fake.google.mockResolvedValue(answer);
    const failed = press(model, async () => Promise.reject(new Error('after the answer')));
    await expect(failed).rejects.toThrow();
    expect(ends()).toMatchObject([endOf(model, proven)]);
  });

  it.each(all)('AC-2 (c) %s, late: %s', async (model, name) => {
    const [answer, proven] = CASES[name];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const late = Promise.withResolvers<object>();
    fake.google.mockReturnValue(late.promise);
    const result = press(model).catch((error: { kind: string }) => error.kind);
    await vi.waitFor(() => expect(fake.google).toHaveBeenCalled(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await result).toBe('timeout');
    vi.useRealTimers();
    late.resolve(answer);
    const expected = proven ? [{ state: 'unknown' }, endOf(model, proven)] : [{ state: 'unknown' }];
    await vi.waitFor(() => expect(ends().slice(1)).toMatchObject(expected), { interval: 1 });
  });

  it.each([
    ['malformed', { inlineData: { mimeType: 5, data: TINY_PNG_BASE64 } }],
    ['null', null],
  ])(
    'AC-3 a part that is %s keeps the picture beside it, at no proven cost',
    async (_name, malformedPart) => {
      fake.google.mockResolvedValue(parts(image, malformedPart)(report(80, 1120, 1200)));
      expect(await press('gemini-nano-banana-2.1')).toHaveProperty('imageBuffer');
      expect(ends()).toMatchObject([{ state: 'unknown' }]);
    }
  );

  it('AC-3 candidates that are no list end the call as an answer without a picture', async () => {
    fake.google.mockResolvedValue(malformed({}));
    const failed = press('gemini-nano-banana-2.1');
    await expect(failed).rejects.toMatchObject({ kind: 'blocked-prompt' });
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
  });

  it('AC-3 a candidate that is null ends the call as an answer without a picture', async () => {
    fake.google.mockResolvedValue({ candidates: [null], usageMetadata: report(80, 1120, 1200) });
    const failed = press('gemini-nano-banana-2.1');
    await expect(failed).rejects.toMatchObject({ kind: 'no-image' });
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
  });

  const UNKNOWN_FIELD = { aFieldOfTomorrow: { marker: 'secret-4711' }, anotherOne: 5 };
  /** A report with an entry in each breakdown; `more` adds to these entries. Known fields alone cost FIVE_MORE. */
  const entriesWith = (more: Record<string, object>, rest: object = {}) => ({
    candidatesTokenCount: 1125,
    totalTokenCount: 1210,
    toolUsePromptTokenCount: 5,
    cachedContentTokenCount: 5,
    ...Object.fromEntries(
      ALL_BREAKDOWNS.map((name) => [name, [{ modality: 'TEXT', tokenCount: 5, ...more[name] }]])
    ),
    ...rest,
  });
  const inEvery = (more: object) =>
    Object.fromEntries(ALL_BREAKDOWNS.map((breakdown) => [breakdown, more]));
  const CODE = [['image_usage_unknown_field']];
  it.each<[string, object, Proven, string[][]]>([
    ['known fields only', entriesWith({}), FIVE_MORE, []],
    ['a null field', entriesWith(inEvery({ aFieldOfTomorrow: null })), FIVE_MORE, []],
    ['an undefined field', entriesWith(inEvery({ aFieldOfTomorrow: undefined })), FIVE_MORE, []],
    [
      'an unknown field in several entries of one breakdown',
      entriesWith({}, { promptTokensDetails: Array(3).fill({ tokenCount: 1, ...UNKNOWN_FIELD }) }),
      FIVE_MORE,
      CODE,
    ],
    [
      'an unknown field in two breakdowns',
      entriesWith({ promptTokensDetails: UNKNOWN_FIELD, cacheTokensDetails: UNKNOWN_FIELD }),
      FIVE_MORE,
      CODE,
    ],
    ...ALL_BREAKDOWNS.map((breakdown): [string, object, Proven, string[][]] => [
      `an unknown field in ${breakdown}`,
      entriesWith({ [breakdown]: UNKNOWN_FIELD }),
      FIVE_MORE,
      CODE,
    ]),
    [
      'an unknown field only in the second entry',
      entriesWith(
        {},
        { promptTokensDetails: [{ tokenCount: 1 }, { tokenCount: 1, ...UNKNOWN_FIELD }] }
      ),
      FIVE_MORE,
      CODE,
    ],
    [
      'an unknown field in each breakdown and in the report',
      entriesWith(inEvery(UNKNOWN_FIELD), UNKNOWN_FIELD),
      FIVE_MORE,
      CODE,
    ],
    [
      'an unknown field beside a contradiction',
      entriesWith({ promptTokensDetails: UNKNOWN_FIELD }, { cachedContentTokenCount: 81 }),
      null,
      CODE,
    ],
    [
      'an unknown field beside a wrong modality in its entry',
      entriesWith({ cacheTokensDetails: { ...UNKNOWN_FIELD, modality: 42 } }),
      null,
      CODE,
    ],
    ...ALL_BREAKDOWNS.flatMap((breakdown) =>
      [null, 5, 'x', {}, UNKNOWN_FIELD, [null], [5], ['x'], [[5]], [undefined]].map(
        (malformed): [string, object, Proven, string[][]] => [
          `${breakdown} malformed as ${JSON.stringify(malformed)}`,
          entriesWith({}, { [breakdown]: malformed }),
          null,
          [],
        ]
      )
    ),
  ])('FR-6 the entries of the breakdowns: %s', async (_name, usageOfPicture, proven, codes) => {
    const [warned, ...others] = (['warn', 'log', 'info'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    fake.google.mockResolvedValue(pictureWith(usageOfPicture));
    expect(await press('gemini-nano-banana-2.1')).toHaveProperty('imageBuffer');
    expect(ends()).toMatchObject([endOf('gemini-nano-banana-2.1', proven)]);
    expect(warned.mock.calls).toEqual(codes);
    const rest = [vi.mocked(console.error), ...others].flatMap(({ mock }) => mock.calls);
    expect(JSON.stringify(rest)).not.toMatch(/aFieldOfTomorrow|anotherOne|secret-4711/);
  });

  it.each<[string, object, string[][]]>([
    ['an unknown field', pictureWith(UNKNOWN_FIELD), [['image_usage_unknown_field']]],
    [
      'an unknown field of an answer that proves nothing',
      parts(sound)(report(80, 1120, 1200, UNKNOWN_FIELD)),
      [['image_usage_unknown_field']],
    ],
    ['an unknown field that is null', pictureWith({ aFieldOfTomorrow: null }), []],
    ['an ordinary report', parts(image)(built.usageMetadata), []],
    ['a report that is no object', parts(image)('80' as unknown as object), []],
    ['a report that is a list', parts(image)([80]), []],
    ['every known field', pictureWith({ ...WRONG }), []],
  ])('FR-6 the log has one code and nothing else for %s', async (_name, answer, codes) => {
    const [warned, ...others] = (['warn', 'log', 'info'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    fake.end.mockRejectedValue(new Error('no database'));
    fake.google.mockResolvedValue(answer);
    await press('gemini-nano-banana-2.1').catch(() => {});
    expect(warned.mock.calls).toEqual(codes);
    const rest = [vi.mocked(console.error), ...others].flatMap(({ mock }) => mock.calls);
    expect(JSON.stringify(rest)).not.toMatch(/aFieldOfTomorrow|anotherOne|secret-4711/);
  });

  /** Presses and lets the call end in one of its three ways; the answer comes in each. */
  async function endBy(end: string, answer: object) {
    const model = 'gemini-nano-banana-2.1';
    fake.google.mockResolvedValue(answer);
    if (end === 'the ordinary end') return void (await press(model).catch(() => {}));
    if (end === 'an error after the answer') {
      return void (await press(model, () => Promise.reject(new Error('after'))).catch(() => {}));
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const late = Promise.withResolvers<object>();
    fake.google.mockReturnValue(late.promise);
    const result = press(model).catch((error: { kind: string }) => error.kind);
    await vi.waitFor(() => expect(fake.google).toHaveBeenCalled(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await result).toBe('timeout');
    expect(console.warn).not.toHaveBeenCalled();
    vi.useRealTimers();
    late.resolve(answer);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  it.each(
    ['the ordinary end', 'an error after the answer', 'a late answer'].flatMap((end) =>
      (
        [
          ['only the fields that must be there', {}, true, 0],
          ['an unknown field', UNKNOWN_FIELD, true, 1],
          [
            'an unknown field and a contradiction',
            { ...UNKNOWN_FIELD, cachedContentTokenCount: 81 },
            false,
            1,
          ],
          [
            'an unknown field in an entry',
            { promptTokensDetails: [{ modality: 'TEXT', tokenCount: 80, ...UNKNOWN_FIELD }] },
            true,
            1,
          ],
          ['an unknown tier, which is no unknown field', { serviceTier: 'x' }, false, 0],
        ] as const
      ).map(([name, rest, proven, codes]) => [end, name, rest, proven, codes] as const)
    )
  )('AC-3 FR-6 %s, with %s', async (end, _name, rest, proven, codes) => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await endBy(end, pictureWith(rest));
    expect(ends().at(-1)).toMatchObject(
      proven ? { state: 'settled', costMicroUsd: BigInt(33_720) } : { state: 'unknown' }
    );
    expect(warned.mock.calls).toEqual(Array(codes).fill(['image_usage_unknown_field']));
  });

  it('FR-6 an answer that is proven before the time is over has the code once', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.google.mockResolvedValue(pictureWith(UNKNOWN_FIELD));
    const answered = Promise.withResolvers<void>();
    const work = Promise.withResolvers<void>();
    const result = press('gemini-3.1-flash-image', () => {
      answered.resolve();
      return work.promise;
    }).catch((error: { kind: string }) => error.kind);
    await answered.promise;
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await result).toBe('timeout');
    vi.useRealTimers();
    work.resolve();
    await vi.waitFor(() => expect(ends()).toHaveLength(3));
    expect(warned.mock.calls).toEqual([['image_usage_unknown_field']]);
  });

  it('AC-3 the numbers of 2.1 are 120 for a refusal without parts', async () => {
    fake.google.mockResolvedValue({
      candidates: [{ finishReason: 'IMAGE_SAFETY', content: { role: 'model', parts: null } }],
      usageMetadata: report(80, undefined, 80),
    });
    await press('gemini-nano-banana-2.1').catch(() => {});
    expect(ends()).toMatchObject([{ state: 'settled', costMicroUsd: BigInt(120) }]);
  });

  it('AC-3 the numbers of 2.1 are 870 for a text of 100 tokens, not 3,120', async () => {
    fake.google.mockResolvedValue(parts(text)(report(80, 100, 180)));
    await press('gemini-nano-banana-2.1').catch(() => {});
    expect(ends()).toMatchObject([{ state: 'settled', costMicroUsd: BigInt(870) }]);
  });

  it('AC-3 the numbers of 2.1 are 33,720 for the usual picture', async () => {
    await personal();
    expect(ends()).toMatchObject([{ state: 'settled', costMicroUsd: BigInt(33_720) }]);
  });

  it('AC-3 the example that is built from the documentation of Google is proven', async () => {
    fake.google.mockResolvedValue(parts(image)(built.usageMetadata));
    await press('gemini-nano-banana-2.1');
    // 80 x 1.5, 1303 x 30 and 433 x 7.5.
    expect(ends()).toMatchObject([{ state: 'settled', costMicroUsd: BigInt(42_458) }]);
  });

  it.each([
    'promptTokenCount',
    'candidatesTokenCount',
    'thoughtsTokenCount',
    'totalTokenCount',
  ] as const)('AC-3 that example without %s proves nothing', async (name) => {
    fake.google.mockResolvedValue(parts(image)({ ...built.usageMetadata, [name]: undefined }));
    await press('gemini-nano-banana-2.1');
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
  });
});

describe('AC-3 exact money', () => {
  const answered = (candidatesTokenCount: number) => ({
    provider: 'gemini' as const,
    model: 'gemini-nano-banana-2.1',
    promptChars: 1,
    outcome: 'ok' as const,
    googleUsageMetadata: {
      promptTokenCount: 1,
      candidatesTokenCount,
      totalTokenCount: candidatesTokenCount + 1,
    },
  });
  const prove = (count: number, times = 1) =>
    proveImageCallCost({
      recorder: { imageAttempts: Array(times).fill(answered(count)), imageRequestSent: true },
      finished: 'result',
    });

  it('AC-3 a count near the largest safe integer is not rounded', () => {
    expect(prove(9_007_199_254_740_989)).toMatchObject({
      state: 'settled',
      costMicroUsd: BigInt('270215977642229672'),
    });
  });

  it('AC-3 a sum that the bigint column cannot hold is not proven', () => {
    // 9223372036854775807 is the largest: 34 answers are below it, 35 are above.
    expect(prove(9_007_199_254_740_989, 34)).toMatchObject({ state: 'settled' });
    expect(prove(9_007_199_254_740_989, 35)).toEqual({ state: 'unknown' });
  });

  it('AC-3 every rate of the tables gives the same as before for ordinary counts', () => {
    const rates = new Set([
      ...Object.values(TEXT_MODEL_RATES).flatMap((rate) => Object.values(rate)),
      ...SUPPORTED_GOOGLE_IMAGE_MODELS.flatMap((model) => {
        const { spec } = resolveImagePricingConfig({ provider: 'gemini', model });
        return [
          spec.inputUsdPerMillion,
          spec.textOutputUsdPerMillion,
          spec.imageOutputUsdPerMillion,
        ];
      }),
    ]);
    expect([...rates].sort((a, b) => a - b)).toEqual([0.25, 0.3, 0.5, 1.5, 2.5, 3, 7.5, 30, 60]);
    const different: string[] = [];
    for (const rate of rates) {
      for (let tokens = 0; tokens <= 200_000; tokens += 1) {
        const before = BigInt(Math.ceil(tokens * rate));
        if (usdPerMillionToMicroUsd(tokens, rate) !== before) different.push(`${tokens} x ${rate}`);
      }
    }
    expect(different).toEqual([]);
  });
});

describe('AC-2 (c) two failed recordings and a late answer', () => {
  /** The call has passed its time, and both tries to record it have failed. */
  async function lost(failures = 1) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = Promise.withResolvers<object>();
    fake.google.mockReturnValue(answer.promise);
    for (let i = 0; i < failures; i += 1) fake.end.mockRejectedValueOnce(new Error('no database'));
    const result = personal().catch((error: { reason: string }) => error.reason);
    await vi.waitFor(() => expect(fake.google).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await result).toBe('reconciliation_db_error');
    vi.useRealTimers();
    expect(ends()).toMatchObject([{ state: 'unknown' }]);
    return answer;
  }

  it('AC-2 (c) ends the call as unknown first and then adds the proven cost', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = await lost();
    answer.resolve(
      picture({ promptTokenCount: 80, candidatesTokenCount: 70_000, totalTokenCount: 70_080 })
    );
    await vi.waitFor(() => expect(ends()).toHaveLength(3));
    expect(ends().slice(1)).toMatchObject([
      { state: 'unknown' },
      { state: 'settled', costMicroUsd: BigInt(2_100_120) },
    ]);
    expect(warned.mock.calls).toEqual([['image_call_above_reservation']]);
  });

  it.each([
    ['above the reservation', 70_000, [['image_call_above_reservation']]],
    ['below it', 1_120, []],
  ])(
    'AC-2 (c) a cost %s adds nothing while the call is not ended as unknown, but has its code',
    async (_name, candidatesTokenCount, codes) => {
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const answer = await lost(2);
      const totalTokenCount = 80 + candidatesTokenCount;
      answer.resolve(picture({ promptTokenCount: 80, candidatesTokenCount, totalTokenCount }));
      await vi.waitFor(() => expect(ends()).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ends()).toMatchObject([{ state: 'unknown' }, { state: 'unknown' }]);
      expect(warned.mock.calls).toEqual(codes);
    }
  );

  it('AC-2 (c) an answer that is proven before the time is over has its code once', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.google.mockResolvedValue(
      picture({ promptTokenCount: 80, candidatesTokenCount: 70_000, totalTokenCount: 70_080 })
    );
    const work = Promise.withResolvers<void>();
    const operation = vi.fn(async () => {
      await generateEmojiImage({ productName: 'quince' });
      operation.mockName('answered');
      await work.promise;
    });
    const result = runImageAiCall(user, 'en', operation).catch((error: { kind: string }) => error);
    await vi.waitFor(() => expect(operation.getMockName()).toBe('answered'));
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await result).toMatchObject({ kind: 'timeout' });
    vi.useRealTimers();
    work.resolve();
    await vi.waitFor(() => expect(ends()).toHaveLength(3));
    expect(warned.mock.calls).toEqual([['image_call_above_reservation']]);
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
