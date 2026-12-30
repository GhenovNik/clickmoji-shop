// @vitest-environment node
import { ApiError } from '@google/genai';
import { getVercelOidcToken } from '@vercel/oidc';
import { ExternalAccountClient, GoogleAuth } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calculateTextOperationCostMicroUsd,
  proveImageCallCost,
  runWithAiUsageRecorder,
} from '@/lib/ai-pricing';
import { runWithAiQuotaContext } from '@/lib/ai-quota-context';
import { EmojiImageGenerationError, EmojiProviderUnavailableError } from './emoji-errors';
import { generateWithGoogleImage } from './emoji-image-adapters';
import { readGoogleAiAccess, readGoogleBatchAccess, takeGoogleBatchKey } from './google-ai-access';
import { generateGoogleText } from './google-text-generation';
import { GoogleTextUnavailableError } from './text-ai-errors';

vi.mock('@vercel/oidc', () => ({ getVercelOidcToken: vi.fn() }));

const PROJECT = 'synthetic-project';
const KEY = 'synthetic-key';
const BEARER = 'synthetic-access-token';
const PRIVATE = 'synthetic-private-provider-message';
const IMAGE = 'gemini-3.1-flash-lite-image';
const TEXT = 'gemini-helium';
const SETTINGS = {
  GCP_PROJECT_ID: PROJECT,
  GCP_PROJECT_NUMBER: '123456789',
  GCP_SERVICE_ACCOUNT_EMAIL: 'account@synthetic-project.iam.gserviceaccount.com',
  GCP_WORKLOAD_IDENTITY_POOL_ID: 'synthetic-pool',
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'synthetic-provider',
};
const successfulText = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
};
const reply = (code: number, status: string) =>
  Response.json({ error: { code, status, message: PRIVATE } }, { status: code });

const runImage = () =>
  runWithAiUsageRecorder(() => generateWithGoogleImage({ productName: 'Milk' }));
const runText = (claim?: () => Promise<void>) =>
  runWithAiUsageRecorder(() => generateGoogleText({ prompt: 'Milk', claim }));
const imageCost = (recorder: ReturnType<typeof runImage>['recorder']) =>
  proveImageCallCost({ recorder, finished: 'error' });
const textCost = (recorder: ReturnType<typeof runText>['recorder']) =>
  calculateTextOperationCostMicroUsd({ attempts: recorder.textAttempts, succeeded: false });

function fakeModel(answer: () => Response = () => Response.json(successfulText)) {
  const fetchModel = vi.fn<typeof fetch>(async () => answer());
  vi.stubGlobal('fetch', fetchModel);
  return fetchModel;
}

function fakeOidc(stage?: 'sts' | 'iam', token = BEARER) {
  vi.mocked(getVercelOidcToken).mockResolvedValue('synthetic-vercel-subject');
  const original = ExternalAccountClient.fromJSON;
  const authRequests = vi.fn(async (url: unknown) => {
    if (String(url).startsWith('https://sts.googleapis.com/')) {
      return stage === 'sts'
        ? reply(403, 'PERMISSION_DENIED')
        : Response.json({ access_token: 'synthetic-sts-token', expires_in: 3600 });
    }
    if (String(url).startsWith('https://iamcredentials.googleapis.com/')) {
      return stage === 'iam'
        ? reply(403, 'PERMISSION_DENIED')
        : Response.json({ accessToken: token, expireTime: '2099-12-30T00:00:00Z' });
    }
    throw new Error('Unexpected Google auth endpoint');
  });
  vi.spyOn(ExternalAccountClient, 'fromJSON').mockImplementation((options) => {
    const client = original(options);
    if (client) client.transporter.defaults.fetchImplementation = authRequests;
    return client;
  });
  return authRequests;
}

beforeEach(() => {
  for (const [name, value] of Object.entries(SETTINGS)) vi.stubEnv(name, value);
  vi.stubEnv('GOOGLE_AI_ACCESS', 'vertex-adc');
  vi.stubEnv('GOOGLE_IMAGE_MODEL', IMAGE);
  vi.stubEnv('GOOGLE_TEXT_MODEL', TEXT);
  vi.stubEnv('GOOGLE_TEXT_MODEL_FALLBACK', 'gemini-3.5-flash-lite');
  vi.stubEnv('GOOGLE_GENAI_API_KEY', KEY);
  vi.stubEnv('GEMINI_API_KEY', 'synthetic-fallback');
  vi.stubEnv('GOOGLE_API_KEY', 'synthetic-sdk-key');
  vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'false');
  vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'false');
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'sdk-project');
  vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-east1');
  vi.stubEnv('GOOGLE_GENAI_API_VERSION', 'bogus-version');
  vi.stubEnv('GOOGLE_VERTEX_BASE_URL', 'https://invalid.example/vertex');
  vi.stubEnv('GOOGLE_GEMINI_BASE_URL', 'https://invalid.example/gemini');
  vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockResolvedValue(BEARER);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.mocked(getVercelOidcToken).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('access selection and real SDK wire format', () => {
  it.each(['vertex-adc', 'vertex-oidc'])(
    'uses the global endpoint and only Bearer auth in %s',
    async (mode) => {
      vi.stubEnv('GOOGLE_AI_ACCESS', mode);
      const authRequests = mode === 'vertex-oidc' ? fakeOidc() : undefined;
      const model = fakeModel(() => reply(401, 'UNAUTHENTICATED'));
      await expect(runImage().promise).rejects.toBeInstanceOf(EmojiProviderUnavailableError);
      await expect(runText().promise).rejects.toBeInstanceOf(ApiError);
      expect(model).toHaveBeenCalledTimes(2);
      for (const [index, [url, init]] of model.mock.calls.entries()) {
        expect(String(url)).toBe(
          `https://aiplatform.googleapis.com/v1beta1/projects/${PROJECT}/locations/global/publishers/google/models/${index ? TEXT : IMAGE}:generateContent`
        );
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe(`Bearer ${BEARER}`);
        expect(headers.has('x-goog-api-key')).toBe(false);
      }
      if (authRequests) {
        expect(GoogleAuth.prototype.getAccessToken).not.toHaveBeenCalled();
        expect(getVercelOidcToken).toHaveBeenCalledTimes(2);
        expect(authRequests.mock.calls.map(([url]) => String(url))).toEqual([
          'https://sts.googleapis.com/v1/token',
          `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SETTINGS.GCP_SERVICE_ACCOUNT_EMAIL}:generateAccessToken`,
          'https://sts.googleapis.com/v1/token',
          `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SETTINGS.GCP_SERVICE_ACCOUNT_EMAIL}:generateAccessToken`,
        ]);
      } else {
        expect(GoogleAuth.prototype.getAccessToken).toHaveBeenCalledTimes(2);
      }
    }
  );

  it.each([undefined, '  ', 'api-key'])(
    'keeps the existing Developer API transport for %j',
    async (mode) => {
      vi.stubEnv('GOOGLE_AI_ACCESS', mode);
      vi.stubEnv('GOOGLE_GENAI_API_VERSION', undefined);
      vi.stubEnv('GOOGLE_GEMINI_BASE_URL', undefined);
      const model = fakeModel(() => reply(401, 'UNAUTHENTICATED'));
      await expect(runImage().promise).rejects.toBeInstanceOf(EmojiProviderUnavailableError);
      await expect(runText().promise).rejects.toBeInstanceOf(ApiError);
      expect(model).toHaveBeenCalledTimes(2);
      for (const [url, init] of model.mock.calls) {
        expect(new URL(String(url)).host).toBe('generativelanguage.googleapis.com');
        const headers = new Headers(init?.headers);
        expect(headers.get('x-goog-api-key')).toBe(KEY);
        expect(headers.has('authorization')).toBe(false);
      }
      expect(GoogleAuth.prototype.getAccessToken).not.toHaveBeenCalled();
    }
  );

  it('checks image whitespace but keeps the legacy text key selection and exact values', () => {
    vi.stubEnv('GOOGLE_AI_ACCESS', undefined);
    vi.stubEnv('GOOGLE_GENAI_API_KEY', '  ');
    expect(readGoogleAiAccess('image')).toBeUndefined();
    expect(readGoogleAiAccess('text')).toEqual({ mode: 'api-key', apiKey: '  ' });
    vi.stubEnv('GOOGLE_GENAI_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', ' spaced ');
    expect(readGoogleAiAccess('text')).toEqual({ mode: 'api-key', apiKey: ' spaced ' });
    expect(readGoogleAiAccess('image')).toBeUndefined();
  });

  it('bypasses the batch Keychain in Vertex mode', async () => {
    const keychain = vi.fn();
    expect(await readGoogleBatchAccess(keychain)).toMatchObject({ mode: 'vertex-adc' });
    expect(keychain).not.toHaveBeenCalled();
    expect(GoogleAuth.prototype.getAccessToken).not.toHaveBeenCalled();
  });

  it.each([undefined, 'api-key', 'vertex-adc', 'vertex-oidc', 'unknown'])(
    'clears the inherited batch key with access setting %j',
    async (mode) => {
      vi.stubEnv('GOOGLE_AI_ACCESS', mode);
      const inherited = takeGoogleBatchKey();
      expect(process.env.GEMINI_API_KEY).toBeUndefined();
      if (mode === undefined || mode === 'api-key') {
        expect(await readGoogleBatchAccess(undefined, inherited)).toMatchObject({
          mode: 'api-key',
          apiKey: 'synthetic-fallback',
        });
      } else {
        expect(inherited).toBeUndefined();
      }
    }
  );
});

describe('configuration and login failures are always before dispatch', () => {
  const verifyNoDispatch = async () => {
    const model = fakeModel();
    const claim = vi.fn();
    const image = runImage();
    const text = runText(claim);
    await Promise.all([
      expect(image.promise).rejects.toBeInstanceOf(EmojiProviderUnavailableError),
      expect(text.promise).rejects.toBeInstanceOf(GoogleTextUnavailableError),
    ]);
    expect(imageCost(image.recorder)).toEqual({ state: 'cancelled' });
    expect(image.recorder.imageRequestSent).toBe(false);
    expect(textCost(text.recorder)).toBe(BigInt(0));
    expect(text.recorder.textAttempts).toEqual([]);
    expect(claim).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  };

  it.each([
    ['unrecognised', 'GOOGLE_AI_ACCESS'],
    ['vertex-adc', 'GCP_PROJECT_ID'],
    ...Object.keys(SETTINGS).map((name) => ['vertex-oidc', name]),
  ])('fails closed for %s with invalid %s', async (mode, name) => {
    vi.stubEnv('GOOGLE_AI_ACCESS', mode);
    if (name !== 'GOOGLE_AI_ACCESS') vi.stubEnv(name, ' ');
    await verifyNoDispatch();
    expect(console.error).toHaveBeenCalledWith({
      code: 'GOOGLE_AI_NOT_CONFIGURED',
      settings: [name],
    });
    expect(GoogleAuth.prototype.getAccessToken).not.toHaveBeenCalled();
    expect(getVercelOidcToken).not.toHaveBeenCalled();
  });

  it.each(['missing subject', 'sts', 'iam', 'missing bearer'] as const)(
    'does not dispatch on OIDC failure: %s',
    async (stage) => {
      vi.stubEnv('GOOGLE_AI_ACCESS', 'vertex-oidc');
      const auth = fakeOidc(
        stage === 'sts' || stage === 'iam' ? stage : undefined,
        stage === 'missing bearer' ? '' : BEARER
      );
      if (stage === 'missing subject') vi.mocked(getVercelOidcToken).mockResolvedValue('');
      await verifyNoDispatch();
      expect(auth).toHaveBeenCalledTimes(stage === 'missing subject' ? 0 : stage === 'sts' ? 2 : 4);
      expect(console.error).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith({ code: 'GOOGLE_AI_LOGIN_UNAVAILABLE' });
    }
  );

  it('does not dispatch when ADC fails and emits no credential error details', async () => {
    vi.mocked(GoogleAuth.prototype.getAccessToken).mockRejectedValue(new Error(PRIVATE));
    await verifyNoDispatch();
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [{ code: 'GOOGLE_AI_LOGIN_UNAVAILABLE' }],
      [{ code: 'GOOGLE_AI_LOGIN_UNAVAILABLE' }],
    ]);
  });

  it('subtracts login time from the retry budget for a caller without a claim', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.mocked(GoogleAuth.prototype.getAccessToken).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4_999));
      return BEARER;
    });
    const model = vi
      .fn<typeof fetch>(async () => Response.json(successfulText))
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 14_000));
        return reply(503, 'UNAVAILABLE');
      });
    vi.stubGlobal('fetch', model);
    const result = runText().promise;
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ text: 'ok' });
    expect(model).toHaveBeenCalledTimes(2);
    expect(
      model.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-server-timeout'))
    ).toEqual(['15', '10']);
  });

  it('bounds hung credential discovery without claiming or sending', async () => {
    vi.useFakeTimers();
    vi.mocked(GoogleAuth.prototype.getAccessToken).mockImplementation(
      () => new Promise(() => undefined)
    );
    const result = verifyNoDispatch();
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
  });

  it('stops waiting when the image operation aborts and ignores a late credential', async () => {
    const fetch = fakeModel();
    const controller = new AbortController();
    let release!: (value: string) => void;
    vi.mocked(GoogleAuth.prototype.getAccessToken).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const operation = runWithAiQuotaContext(
      { kind: 'image', abortSignal: controller.signal },
      async () => {
        const image = runImage();
        controller.abort();
        await expect(image.promise).rejects.toBeInstanceOf(EmojiProviderUnavailableError);
        expect(imageCost(image.recorder)).toEqual({ state: 'cancelled' });
      }
    );
    await operation.promise;
    release(BEARER);
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Vertex model replies keep Gemini API classification, costs and retries', () => {
  it.each([
    [400, 'FAILED_PRECONDITION', ApiError, ApiError, 1, BigInt(0)],
    [401, 'UNAUTHENTICATED', EmojiProviderUnavailableError, ApiError, 1, BigInt(0)],
    [403, 'PERMISSION_DENIED', EmojiProviderUnavailableError, ApiError, 1, BigInt(0)],
    [404, 'NOT_FOUND', ApiError, ApiError, 1, BigInt(0)],
    [
      429,
      'RESOURCE_EXHAUSTED',
      EmojiProviderUnavailableError,
      GoogleTextUnavailableError,
      3,
      BigInt(0),
    ],
    [500, 'INTERNAL', ApiError, ApiError, 1, BigInt(30_822)],
    [503, 'UNAVAILABLE', ApiError, GoogleTextUnavailableError, 3, BigInt(92_466)],
    [504, 'DEADLINE_EXCEEDED', ApiError, ApiError, 1, BigInt(30_822)],
  ] as const)(
    'keeps the policy for HTTP %i %s',
    async (status, code, imageClass, textClass, textCalls, cost) => {
      vi.useFakeTimers();
      vi.stubEnv('GOOGLE_TEXT_MODEL_FALLBACK', undefined);
      const model = fakeModel(() => reply(status, code));
      const image = runImage();
      await expect(image.promise).rejects.toBeInstanceOf(imageClass);
      expect(model).toHaveBeenCalledTimes(1);
      expect(imageCost(image.recorder)).toEqual({
        state: 'settled',
        costMicroUsd: BigInt(0),
        billed: false,
      });
      model.mockClear();
      if ([400, 403, 404].includes(status))
        vi.stubEnv('GOOGLE_TEXT_MODEL_FALLBACK', 'gemini-3.5-flash-lite');
      const text = runText();
      const checked = expect(text.promise).rejects.toBeInstanceOf(textClass);
      await vi.runAllTimersAsync();
      await checked;
      expect(model).toHaveBeenCalledTimes(textCalls);
      expect(
        model.mock.calls.every(([url]) => String(url).includes(`/models/${TEXT}:generateContent`))
      ).toBe(true);
      expect(textCost(text.recorder)).toBe(cost);
      if ([400, 403, 404].includes(status)) {
        expect(vi.mocked(console.error).mock.calls).toEqual([
          [{ code: 'GOOGLE_VERTEX_MODEL_REFUSED', model: IMAGE, status }],
          [{ code: 'GOOGLE_VERTEX_MODEL_REFUSED', model: TEXT, status }],
        ]);
      }
    }
  );

  const usage = {
    promptTokenCount: 100,
    candidatesTokenCount: 0,
    thoughtsTokenCount: 0,
    totalTokenCount: 100,
    trafficType: 'ON_DEMAND',
  };

  it.each([
    [
      'blocked-prompt',
      { promptFeedback: { blockReason: 'SAFETY' } },
      BigInt(1_016),
      BigInt(30_822),
    ],
    [
      'blocked-prompt',
      { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: usage },
      BigInt(25),
      BigInt(150),
    ],
    [
      'blocked',
      { candidates: [{ finishReason: 'SAFETY' }], usageMetadata: usage },
      BigInt(25),
      BigInt(150),
    ],
  ] as const)(
    'records 200 %s for Vertex on-demand usage',
    async (kind, body, imageUsd, textUsd) => {
      const model = fakeModel(() => Response.json(body));
      const image = runImage();
      await expect(image.promise).rejects.toBeInstanceOf(EmojiImageGenerationError);
      await expect(image.promise).rejects.toMatchObject({ kind });
      expect(
        proveImageCallCost({
          recorder: image.recorder,
          finished: 'error',
          inputCeilingMicroUsd: BigInt(1_016),
        })
      ).toMatchObject({
        state: 'settled',
        costMicroUsd: imageUsd,
        billed: true,
      });
      const text = runText();
      await expect(text.promise).rejects.toThrow('No response from AI');
      expect(textCost(text.recorder)).toBe(textUsd);
      expect(model).toHaveBeenCalledTimes(2);
    }
  );
});
