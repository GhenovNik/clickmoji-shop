import type { GoogleGenAI } from '@google/genai';
import {
  createGoogleKeyClient,
  createGoogleVertexClient,
  logVertexModelRejection,
  readGoogleAiAccess,
} from './google-ai-access';
import { AI_INPUT_LIMITS, AiInputTooLargeError } from '@/lib/ai-input-validation';
import {
  MAX_TEXT_OUTPUT_TOKENS,
  promptTokenUpperBound,
  recordTextProviderAttempt,
  TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD,
} from '@/lib/ai-pricing';
import { getActiveAiQuotaContext } from '@/lib/ai-quota-context';
import {
  GOOGLE_TEXT_MODEL_ENV,
  GOOGLE_TEXT_MODEL_FALLBACK_ENV,
  GoogleTextModelConfigurationError,
  resolveGoogleTextModel,
  resolveGoogleTextModelFallback,
  SUPPORTED_GOOGLE_TEXT_MODELS,
} from '@/lib/services/google-text-model';
import {
  GoogleTextUnavailableError,
  isTransientTextAiErrorCode,
  textAiErrorCode,
  textAiErrorLog,
} from '@/lib/services/text-ai-errors';

const MAX_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 15_000;
// Gemini rejects shorter server deadlines with INVALID_ARGUMENT.
const MIN_DEADLINE_MS = 10_000;
const TOTAL_BUDGET_MS = 30_000;

// Only explicit client/validation/auth/rate-limit rejections are guaranteed non-billed.
// Ambiguous upstream failures (408, 500, 502, 503, 504, UNAVAILABLE, TIMEOUT, network resets)
// are recorded as potentially billed ('timeout' / 'error').
const NON_BILLABLE_ERROR_CODES = new Set([
  '400',
  '401',
  '403',
  '404',
  '422',
  '429',
  'RESOURCE_EXHAUSTED',
]);

async function generateAttempt(
  client: GoogleGenAI,
  prompt: string,
  promptBytes: number,
  model: string,
  timeoutMs: number
): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new DOMException('Google text attempt timed out', 'TimeoutError'));
      controller.abort();
    }, timeoutMs);
  });
  try {
    // Race as well as abort: an SDK/transport that ignores cancellation must still settle.
    const result = await Promise.race([
      client.models.generateContent({
        model,
        contents: prompt,
        config: {
          candidateCount: 1,
          responseMimeType: 'application/json',
          maxOutputTokens: MAX_TEXT_OUTPUT_TOKENS,
          abortSignal: controller.signal,
          httpOptions: { timeout: timeoutMs, retryOptions: { attempts: 1 } },
        },
      }),
      timeout,
    ]);
    recordTextProviderAttempt({
      model,
      promptChars: prompt.length,
      promptBytes,
      outcome: 'ok',
      usageMetadata: result.usageMetadata,
    });
    if (!result.text) throw new Error('No response from AI');
    return result.text;
  } catch (error) {
    if (!(error instanceof Error && error.message === 'No response from AI')) {
      const code = textAiErrorCode(error);
      const outcome =
        code === 'TIMEOUT' || code === '408'
          ? 'timeout'
          : NON_BILLABLE_ERROR_CODES.has(code)
            ? 'rejected'
            : 'error';
      recordTextProviderAttempt({
        model,
        promptChars: prompt.length,
        promptBytes,
        outcome,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared text-only policy; image generation deliberately does not use these retries.
 *
 * `claim` is for a caller that may pay for at most one request. It runs right before the first
 * attempt, after every check, and may refuse by throwing. With it, only an attempt that is surely
 * not billed is followed by another one, on either model.
 *
 * `beforeRetry` is asked after the pause before each further attempt and may refuse by throwing: the
 * right to pay may have ended since the first one.
 */
export async function generateGoogleText({
  apiKey,
  prompt,
  claim,
  beforeRetry,
}: {
  apiKey?: string;
  prompt: string;
  claim?: () => Promise<void>;
  beforeRetry?: () => Promise<void>;
}) {
  // Validate both settings before constructing the SDK, even when primary would succeed.
  let primary: string;
  let fallback: string | undefined;
  try {
    primary = resolveGoogleTextModel();
    fallback = resolveGoogleTextModelFallback();
  } catch (error) {
    if (error instanceof GoogleTextModelConfigurationError) {
      // Never log the raw configured value or Error.message: either could contain a pasted key.
      console.error('Google text model configuration rejected:', {
        code: error.code,
        env: error.env,
        expected: 'An explicitly supported generateContent text-generation model',
        supportedModels: SUPPORTED_GOOGLE_TEXT_MODELS,
      });
    }
    throw error;
  }

  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (
    prompt.length > AI_INPUT_LIMITS.MAX_TEXT_PROMPT_CHARS ||
    promptBytes > AI_INPUT_LIMITS.MAX_TEXT_PROMPT_BYTES
  ) {
    throw new AiInputTooLargeError('Text AI prompt exceeds maximum length');
  }

  const quotaCtx = getActiveAiQuotaContext();
  if (quotaCtx?.kind === 'text' && quotaCtx.textBounds) {
    const promptTokens = promptTokenUpperBound(prompt, TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD);
    if (promptTokens > quotaCtx.textBounds.maxPromptTokens) {
      throw new AiInputTooLargeError('Text AI prompt exceeds reserved monthly budget bound');
    }
    if (primary !== quotaCtx.textBounds.primaryModel) {
      throw new GoogleTextModelConfigurationError(primary, GOOGLE_TEXT_MODEL_ENV);
    }
    if (fallback !== quotaCtx.textBounds.fallbackModel) {
      throw new GoogleTextModelConfigurationError(
        fallback ?? primary,
        GOOGLE_TEXT_MODEL_FALLBACK_ENV
      );
    }
  }

  // Leave client-level retryOptions unset. Transport tests guard one fetch per attempt
  // and preservation of the structured HTTP status needed by the retry policy.
  const access = readGoogleAiAccess('text', apiKey);
  if (!access) throw new GoogleTextUnavailableError();
  const vertexDeadline = Date.now() + TOTAL_BUDGET_MS;
  let client: GoogleGenAI;
  if (access.mode === 'api-key') {
    client = createGoogleKeyClient(access);
  } else {
    try {
      client = await createGoogleVertexClient(access, getActiveAiQuotaContext()?.abortSignal);
    } catch {
      throw new GoogleTextUnavailableError();
    }
    // Smart-create rechecks family access after login, like it does after a retry pause.
    if (!claim) await beforeRetry?.();
    if (vertexDeadline - Date.now() < MIN_DEADLINE_MS) throw new GoogleTextUnavailableError();
  }
  await claim?.();
  const deadline = access.mode === 'api-key' ? Date.now() + TOTAL_BUDGET_MS : vertexDeadline;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    // The SDK rounds X-Server-Timeout up to whole seconds. Round down first so even
    // the server deadline fits the budget, and use the same duration for local abort.
    const timeoutMs = Math.floor(Math.min(ATTEMPT_TIMEOUT_MS, remaining) / 1_000) * 1_000;
    if (timeoutMs < MIN_DEADLINE_MS) throw new GoogleTextUnavailableError();
    const model = attempt === MAX_ATTEMPTS ? (fallback ?? primary) : primary;
    try {
      const text = await generateAttempt(client, prompt, promptBytes, model, timeoutMs);
      console.info({ code: 'OK', attempt });
      return { text, model };
    } catch (error) {
      // Transient failures become a generic 503 before either route's catch runs.
      if (access.mode !== 'api-key' && logVertexModelRejection(error, model)) throw error;
      const failure = textAiErrorLog(error);
      const diagnostic = typeof failure === 'string' ? { code: failure } : failure;
      console.info({ ...diagnostic, attempt });
      const { code } = diagnostic;
      if (!isTransientTextAiErrorCode(code)) throw error;
      if (claim && !NON_BILLABLE_ERROR_CODES.has(code)) throw new GoogleTextUnavailableError();
      if (attempt === MAX_ATTEMPTS) throw new GoogleTextUnavailableError();
    }
    // Equal jitter: [500, 1000) ms then [1000, 2000) ms, never a post-exhaustion sleep.
    const baseDelay = 500 * 2 ** (attempt - 1);
    const delay = Math.floor(baseDelay * (1 + Math.random()));
    if (deadline - Date.now() - delay < MIN_DEADLINE_MS) throw new GoogleTextUnavailableError();
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (beforeRetry) await beforeRetry();
  }
  throw new GoogleTextUnavailableError();
}
