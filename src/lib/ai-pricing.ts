import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  GenerateContentResponseUsageMetadata,
  MediaModality,
  ModalityTokenCount,
} from '@google/genai';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import {
  AiCostUnboundedError,
  EmojiImageGenerationError,
  type EmojiProvider,
} from '@/lib/services/emoji-errors';
import {
  DEFAULT_GOOGLE_TEXT_MODEL,
  resolveGoogleTextModel,
  resolveGoogleTextModelFallback,
} from '@/lib/services/google-text-model';

export const ZERO_MICRO_USD = BigInt(0);
export const MICRO_USD_PER_USD = BigInt(1_000_000);
export const MAX_TEXT_ATTEMPTS = 3;
export const MAX_TEXT_OUTPUT_TOKENS = 4_096;
export const TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD = 64;
export const IMAGE_PROMPT_FRAMING_TOKEN_OVERHEAD = 64;
export const DEFAULT_TEXT_PROMPT_TOKEN_BOUND =
  AI_INPUT_LIMITS.MAX_TEXT_PROMPT_BYTES + TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD;
export const DEFAULT_IMAGE_PROMPT_TOKEN_BOUND =
  AI_INPUT_LIMITS.MAX_IMAGE_PROMPT_BYTES + IMAGE_PROMPT_FRAMING_TOKEN_OVERHEAD;

export const DEFAULT_GOOGLE_IMAGE_MODEL = 'gemini-3.1-flash-lite-image';
export const BRANDED_GOOGLE_IMAGE_MODEL = 'gemini-nano-banana-3';
export const PERSONAL_GOOGLE_IMAGE_MODEL = 'gemini-nano-banana-2.1';
// One photo of up to 1024 x 1024 pixels: at most 1,120 tokens for Google, doubled for framing.
export const REFERENCE_TOKEN_BOUND = 2_240;
// The longest prompt plus one photo. Every personal picture, by text or by photo, reserves this input.
export const PERSONAL_IMAGE_PROMPT_TOKEN_BOUND =
  DEFAULT_IMAGE_PROMPT_TOKEN_BOUND + REFERENCE_TOKEN_BOUND;
const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-2.5-flare';
const DEFAULT_GOOGLE_ASPECT_RATIO = '1:1';
const DEFAULT_OUTPUT_COUNT = 1;

type TokenRatesPerMillionUsd = {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
};

/**
 * Conservative standard paid-tier rates per 1M tokens (including thinking tokens in output),
 * aligned with https://ai.google.dev/gemini-api/docs/pricing.
 * Helium Standard: https://aistudio.google.com/docs/pricing#gemini-helium
 */
export const TEXT_MODEL_RATES: Record<string, TokenRatesPerMillionUsd> = {
  'gemini-helium': { inputUsdPerMillion: 1.5, outputUsdPerMillion: 7.5 },
  'gemini-3.5-flash-lite': { inputUsdPerMillion: 0.3, outputUsdPerMillion: 2.5 },
  'gemini-2.5-flash': { inputUsdPerMillion: 0.3, outputUsdPerMillion: 2.5 },
};

const MAX_TEXT_RATE: TokenRatesPerMillionUsd = {
  inputUsdPerMillion: 1.5,
  outputUsdPerMillion: 7.5,
};

type GoogleGenerateContentImageSpec = {
  provider: 'gemini';
  adapter: 'generateContent';
  inputUsdPerMillion: number;
  textOutputUsdPerMillion: number;
  imageOutputUsdPerMillion: number;
  imageSizeTokens: Record<string, number>;
  defaultImageSize: string;
  supportedAspectRatios: readonly string[];
  // Reservation estimate, never sent: Google image models have no billing cap parameter.
  maxOutputTokens: number;
  explicitImageSize?: boolean;
  candidateCount: 1;
  maxOutputCount: number;
};

export type SupportedImageModelSpec = GoogleGenerateContentImageSpec;

/**
 * Official image model pricing and the per-call reservation registry.
 * Sources:
 * - https://aistudio.google.com/docs/models/gemini-nano-banana-3
 * - https://aistudio.google.com/docs/models/gemini-nano-banana-2.1
 * - https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image
 * - https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-image
 * - https://aistudio.google.com/docs/thinking#token-limits
 * The reservation is the published output limit at the most expensive output rate. It is an
 * estimate, not a proven maximum: Google confirms no request parameter that caps the billable
 * output of these models (the earlier confirmation for gemini-3.1-flash-image was withdrawn on
 * 2026-12-14). A call that costs more is recorded in full and counts against the month.
 */
const squareImage = {
  provider: 'gemini',
  adapter: 'generateContent',
  imageOutputUsdPerMillion: 30,
  imageSizeTokens: { '1K': 1_120 },
  defaultImageSize: '1K',
  supportedAspectRatios: ['1:1'],
  maxOutputTokens: 65_536,
  explicitImageSize: true,
  candidateCount: 1,
  maxOutputCount: 1,
} as const;
const SUPPORTED_IMAGE_MODEL_SPECS: Record<string, SupportedImageModelSpec> = {
  [DEFAULT_GOOGLE_IMAGE_MODEL]: {
    ...squareImage,
    inputUsdPerMillion: 0.25,
    textOutputUsdPerMillion: 1.5,
  },
  // Its page says 32,768 output tokens and models.list says 65,536 (2026-12-24): the higher one counts.
  [PERSONAL_GOOGLE_IMAGE_MODEL]: {
    ...squareImage,
    inputUsdPerMillion: 1.5,
    textOutputUsdPerMillion: 7.5,
  },
  [BRANDED_GOOGLE_IMAGE_MODEL]: {
    ...squareImage,
    inputUsdPerMillion: 1.5,
    textOutputUsdPerMillion: 7.5,
  },
  'gemini-3.1-flash-image': {
    provider: 'gemini',
    adapter: 'generateContent',
    inputUsdPerMillion: 0.5,
    textOutputUsdPerMillion: 3.0,
    imageOutputUsdPerMillion: 60,
    imageSizeTokens: { '0.5K': 747, '1K': 1_120, '2K': 1_680, '4K': 2_520 },
    defaultImageSize: '1K',
    supportedAspectRatios: ['1:1'],
    maxOutputTokens: 32_768,
    candidateCount: 1,
    maxOutputCount: 1,
  },
};

export const UNBOUNDED_OPENAI_IMAGE_MODELS = Object.freeze([
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2',
  'gpt-image-1.5',
] as const);

export const SUPPORTED_GOOGLE_IMAGE_MODELS = Object.freeze(
  Object.entries(SUPPORTED_IMAGE_MODEL_SPECS)
    .filter(([, spec]) => spec.provider === 'gemini')
    .map(([model]) => model)
);

export const SUPPORTED_OPENAI_IMAGE_MODELS = Object.freeze([] as const);

export type GoogleUsageMetadataLike = {
  promptTokenCount?: unknown;
  candidatesTokenCount?: unknown;
  thoughtsTokenCount?: unknown;
  toolUsePromptTokenCount?: unknown;
  totalTokenCount?: unknown;
  promptTokensDetails?: unknown;
  toolUsePromptTokensDetails?: unknown;
  candidatesTokensDetails?: unknown;
  cachedContentTokenCount?: unknown;
  cacheTokensDetails?: unknown;
  initialPromptTokenCount?: unknown;
  serviceTier?: unknown;
  trafficType?: unknown;
};

export type OpenAIImageUsageLike = {
  input_tokens?: unknown;
  output_tokens?: unknown;
  total_tokens?: unknown;
  input_tokens_details?: {
    text_tokens?: unknown;
    image_tokens?: unknown;
  };
  output_tokens_details?: {
    text_tokens?: unknown;
    image_tokens?: unknown;
  };
};

export type AttemptOutcome = 'ok' | 'rejected' | 'timeout' | 'error';

export type RecordedTextAttempt = {
  model: string;
  promptChars: number;
  promptBytes?: number;
  outcome: AttemptOutcome;
  usageMetadata?: GoogleUsageMetadataLike;
};

export type RecordedImageAttempt = {
  provider: EmojiProvider;
  model: string;
  promptChars: number;
  promptBytes?: number;
  size?: string;
  quality?: string;
  imageSize?: string;
  aspectRatio?: string;
  outputCount?: number;
  /** What came in all candidates: final pictures, final texts, and everything else, also thoughts. */
  finalImagePartsCount?: number;
  finalTextPartsCount?: number;
  otherPartsCount?: number;
  /** The sum of the tokens that the candidates name themselves. */
  candidateTokensSum?: number;
  outcome: AttemptOutcome;
  /** The provider's HTTP status, when available. A failure without it proves nothing. */
  httpStatus?: number;
  /** An answer without candidates that names the reason of a blocked prompt. */
  blockedPrompt?: boolean;
  googleVertex?: boolean;
  googleUsageMetadata?: GoogleUsageMetadataLike;
  openaiUsage?: OpenAIImageUsageLike;
};

export type AiUsageRecorder = {
  textAttempts: RecordedTextAttempt[];
  imageAttempts: RecordedImageAttempt[];
  /** Set right before a picture request leaves; until then nothing can be billed. */
  imageRequestSent: boolean;
};

const usageRecorderStorage = new AsyncLocalStorage<AiUsageRecorder>();

export function runWithAiUsageRecorder<T>(fn: () => Promise<T>): {
  recorder: AiUsageRecorder;
  promise: Promise<T>;
} {
  const recorder: AiUsageRecorder = {
    textAttempts: [],
    imageAttempts: [],
    imageRequestSent: false,
  };
  const promise = usageRecorderStorage.run(recorder, fn);
  return { recorder, promise };
}

export function recordTextProviderAttempt(attempt: RecordedTextAttempt): void {
  const recorder = usageRecorderStorage.getStore();
  if (recorder) {
    recorder.textAttempts.push(attempt);
  }
}

export function markImageRequestSent(): void {
  const recorder = usageRecorderStorage.getStore();
  if (recorder) recorder.imageRequestSent = true;
}

export function recordImageProviderAttempt(attempt: RecordedImageAttempt): void {
  const recorder = usageRecorderStorage.getStore();
  if (recorder) {
    recorder.imageAttempts.push(attempt);
  }
}

export function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

export function usdPerMillionToMicroUsd(tokens: number, usdPerMillion: number): bigint {
  if (tokens <= 0 || usdPerMillion <= 0) return ZERO_MICRO_USD;
  // Since 1 USD = 1_000_000 micro-USD, usdPerMillion equals micro-USD per single token.
  // The decimal rate is taken as an exact fraction: a product of floats loses the last digits of a
  // large count. Round up so positive usage never rounds down to 0 micro-USD.
  const [whole, decimals = ''] = String(usdPerMillion).split('.');
  const denominator = BigInt(`1${'0'.repeat(decimals.length)}`);
  const product = BigInt(tokens) * BigInt(whole + decimals);
  return (product + denominator - BigInt(1)) / denominator;
}

/**
 * Conservative upper bound on tokenizer input tokens for a UTF-8 prompt string.
 * In byte-level BPE / SentencePiece tokenizers, every content token covers >= 1 UTF-8 byte,
 * plus fixed role/turn/MIME framing tokens (bounded by `framingOverhead`).
 */
export function promptTokenUpperBound(
  prompt: string,
  framingOverhead = TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD
): number {
  return Buffer.byteLength(prompt, 'utf8') + framingOverhead;
}

export function promptTokenUpperBoundFromBytes(
  utf8Bytes: number,
  framingOverhead = TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD
): number {
  const safeBytes = Math.max(0, Math.ceil(utf8Bytes));
  return safeBytes + framingOverhead;
}

function attemptInputTokenUpperBound(
  attempt: { promptChars: number; promptBytes?: number },
  framingOverhead: number
): number {
  if (
    attempt.promptBytes !== undefined &&
    Number.isSafeInteger(attempt.promptBytes) &&
    attempt.promptBytes >= 0
  ) {
    return attempt.promptBytes + framingOverhead;
  }
  // Worst-case UTF-8 byte expansion per UTF-16 code unit is 3 bytes (surrogate pairs: 2 units -> 4 bytes <= 6).
  const safeChars = Math.max(0, Math.ceil(attempt.promptChars));
  return safeChars * 3 + framingOverhead;
}

export function estimateSmartProductPromptTokens({
  productName,
  categoryId,
  categories,
}: {
  productName: string;
  categoryId?: string;
  categories: Array<{ name: string; nameEn: string }>;
}): number {
  // Template overhead (~1450 bytes) + per-category line/hint overhead (~120 bytes) + framing.
  const categoryBytes = categories.reduce(
    (sum, category) =>
      sum +
      Buffer.byteLength(category.name, 'utf8') +
      Buffer.byteLength(category.nameEn, 'utf8') +
      120,
    0
  );
  const inputBytes =
    Buffer.byteLength(productName, 'utf8') +
    (categoryId ? Buffer.byteLength(categoryId, 'utf8') : 0) +
    categoryBytes +
    2_500;
  return promptTokenUpperBoundFromBytes(inputBytes, TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD);
}

export function estimateBulkProductsPromptTokens({
  productNames,
  categories,
}: {
  productNames: string[];
  categories: Array<{ name: string; nameEn: string }>;
}): number {
  const namesBytes = productNames.reduce(
    (sum, name) => sum + Buffer.byteLength(name, 'utf8') + 16,
    0
  );
  const categoryBytes = categories.reduce(
    (sum, category) =>
      sum +
      Buffer.byteLength(category.name, 'utf8') +
      Buffer.byteLength(category.nameEn, 'utf8') +
      120,
    0
  );
  const inputBytes = namesBytes + categoryBytes + 2_000;
  return promptTokenUpperBoundFromBytes(inputBytes, TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD);
}

export function estimateShoppingListPromptTokens({
  lines,
  categories,
  catalog,
}: {
  lines: string[];
  categories: Array<{ name: string; nameEn: string }>;
  catalog: Array<{ id: string; name: string; nameEn: string; categoryName: string }>;
}): number {
  const categoryBytes = categories.reduce(
    (sum, category) =>
      sum +
      Buffer.byteLength(category.name, 'utf8') +
      Buffer.byteLength(category.nameEn, 'utf8') +
      120,
    0
  );
  const catalogBytes = catalog.reduce(
    (sum, product) =>
      sum +
      Buffer.byteLength(product.id, 'utf8') +
      Buffer.byteLength(product.name, 'utf8') +
      Buffer.byteLength(product.nameEn, 'utf8') +
      Buffer.byteLength(product.categoryName, 'utf8') +
      32,
    0
  );
  // Each line also carries its number, a separator and a line break.
  const lineBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8') + 16, 0);
  const inputBytes = lineBytes + categoryBytes + catalogBytes + 3_500;
  return promptTokenUpperBoundFromBytes(inputBytes, TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD);
}

export function estimateEmojiPromptTokens(
  productName: string,
  description?: string,
  hasPhoto = false
): number {
  const inputBytes =
    Buffer.byteLength(productName, 'utf8') +
    (description ? Buffer.byteLength(description, 'utf8') : 0) +
    1_024 +
    (hasPhoto ? REFERENCE_TOKEN_BOUND : 0);
  return promptTokenUpperBoundFromBytes(inputBytes, IMAGE_PROMPT_FRAMING_TOKEN_OVERHEAD);
}

function textRatesForModel(model: string): TokenRatesPerMillionUsd {
  return TEXT_MODEL_RATES[model] ?? MAX_TEXT_RATE;
}

function assertSupportedTextModelRate(model: string): TokenRatesPerMillionUsd {
  const rates = TEXT_MODEL_RATES[model];
  if (!rates) {
    throw new Error(`Unsupported text model for pricing: ${model}`);
  }
  return rates;
}

export function resolveTextCallPricingConfig(options?: {
  primaryModel?: string;
  fallbackModel?: string;
  prompt?: string;
  maxPromptTokens?: number;
}): {
  primaryModel: string;
  fallbackModel: string | undefined;
  maxPromptTokens: number;
  ceilingMicroUsd: bigint;
} {
  const primaryModel = options?.primaryModel ?? resolveGoogleTextModel();
  const fallbackModel =
    options?.fallbackModel !== undefined ? options.fallbackModel : resolveGoogleTextModelFallback();

  assertSupportedTextModelRate(primaryModel);
  if (fallbackModel) {
    assertSupportedTextModelRate(fallbackModel);
  }

  const maxPromptTokens =
    options?.prompt !== undefined
      ? promptTokenUpperBound(options.prompt, TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD)
      : (options?.maxPromptTokens ?? DEFAULT_TEXT_PROMPT_TOKEN_BOUND);

  if (!Number.isSafeInteger(maxPromptTokens) || maxPromptTokens < 0) {
    throw new Error('Invalid maxPromptTokens for text pricing');
  }

  const primaryCeiling = estimateTextAttemptCeilingMicroUsd(primaryModel, maxPromptTokens);
  const finalCeiling = estimateTextAttemptCeilingMicroUsd(
    fallbackModel ?? primaryModel,
    maxPromptTokens
  );

  return {
    primaryModel,
    fallbackModel,
    maxPromptTokens,
    ceilingMicroUsd: primaryCeiling * BigInt(2) + finalCeiling,
  };
}

export function estimateTextAttemptCeilingMicroUsd(
  model: string,
  maxPromptTokens = DEFAULT_TEXT_PROMPT_TOKEN_BOUND
): bigint {
  const rates = assertSupportedTextModelRate(model);
  return (
    usdPerMillionToMicroUsd(maxPromptTokens, rates.inputUsdPerMillion) +
    usdPerMillionToMicroUsd(MAX_TEXT_OUTPUT_TOKENS, rates.outputUsdPerMillion)
  );
}

export function estimateTextCallCeilingMicroUsd(options?: {
  primaryModel?: string;
  fallbackModel?: string;
  prompt?: string;
  maxPromptTokens?: number;
}): bigint {
  return resolveTextCallPricingConfig(options).ceilingMicroUsd;
}

function parseUsageMetadataCounters(meta: GoogleUsageMetadataLike | undefined): {
  promptTokens?: number;
  toolTokens?: number;
  candidatesTokens?: number;
  thoughtsTokens?: number;
  totalTokens?: number;
  anyPositive: boolean;
} {
  const promptTokens =
    meta && typeof meta === 'object' ? safeNonNegativeInt(meta.promptTokenCount) : undefined;
  const toolTokens =
    meta && typeof meta === 'object' ? safeNonNegativeInt(meta.toolUsePromptTokenCount) : undefined;
  const candidatesTokens =
    meta && typeof meta === 'object' ? safeNonNegativeInt(meta.candidatesTokenCount) : undefined;
  const thoughtsTokens =
    meta && typeof meta === 'object' ? safeNonNegativeInt(meta.thoughtsTokenCount) : undefined;
  const totalTokens =
    meta && typeof meta === 'object' ? safeNonNegativeInt(meta.totalTokenCount) : undefined;

  const anyPositive =
    (promptTokens ?? 0) > 0 ||
    (toolTokens ?? 0) > 0 ||
    (candidatesTokens ?? 0) > 0 ||
    (thoughtsTokens ?? 0) > 0 ||
    (totalTokens ?? 0) > 0;

  return {
    promptTokens,
    toolTokens,
    candidatesTokens,
    thoughtsTokens,
    totalTokens,
    anyPositive,
  };
}

/**
 * Computes conservative upper-bound component token counts compatible with partial `UsageMetadata`.
 * Never subtracts an unmeasured input estimate from `totalTokenCount`: when `totalTokenCount` is
 * present, unattributed tokens above the measured minimums are allocated from highest-rate to
 * lowest-rate missing components (`candidates` -> `thoughts` -> `prompt` -> `residual`).
 */
function resolveGenerateContentUsageBounds({
  counters,
  promptUpperBound,
  maxOutputTokens,
}: {
  counters: ReturnType<typeof parseUsageMetadataCounters>;
  promptUpperBound: number;
  maxOutputTokens: number;
}): {
  inputTokens: number;
  candidatesTokens: number;
  thoughtsTokens: number;
  residualTokens: number;
} {
  const { promptTokens, toolTokens, candidatesTokens, thoughtsTokens, totalTokens } = counters;
  const knownTool = toolTokens ?? 0;

  if (totalTokens === undefined) {
    const effectivePrompt = promptTokens ?? promptUpperBound;
    let effectiveCandidates: number;
    let effectiveThoughts: number;

    if (candidatesTokens !== undefined && thoughtsTokens !== undefined) {
      effectiveCandidates = candidatesTokens;
      effectiveThoughts = thoughtsTokens;
    } else if (candidatesTokens === undefined && thoughtsTokens !== undefined) {
      effectiveThoughts = thoughtsTokens;
      effectiveCandidates = Math.max(0, maxOutputTokens - thoughtsTokens);
    } else if (candidatesTokens !== undefined && thoughtsTokens === undefined) {
      effectiveCandidates = candidatesTokens;
      effectiveThoughts = Math.max(0, maxOutputTokens - candidatesTokens);
    } else {
      effectiveCandidates = maxOutputTokens;
      effectiveThoughts = 0;
    }

    return {
      inputTokens: effectivePrompt + knownTool,
      candidatesTokens: effectiveCandidates,
      thoughtsTokens: effectiveThoughts,
      residualTokens: 0,
    };
  }

  let effectivePrompt = promptTokens ?? 0;
  let effectiveCandidates = candidatesTokens ?? 0;
  let effectiveThoughts = thoughtsTokens ?? 0;
  let remaining = Math.max(
    0,
    totalTokens - (effectivePrompt + knownTool + effectiveCandidates + effectiveThoughts)
  );

  if (candidatesTokens === undefined) {
    const cHeadroom = Math.max(0, maxOutputTokens - effectiveCandidates - effectiveThoughts);
    const addC = Math.min(remaining, cHeadroom);
    effectiveCandidates += addC;
    remaining -= addC;
  }

  if (thoughtsTokens === undefined) {
    const tHeadroom = Math.max(0, maxOutputTokens - effectiveCandidates - effectiveThoughts);
    const addT = Math.min(remaining, tHeadroom);
    effectiveThoughts += addT;
    remaining -= addT;
  }

  if (promptTokens === undefined) {
    const pHeadroom = Math.max(0, promptUpperBound - effectivePrompt);
    const addP = Math.min(remaining, pHeadroom);
    effectivePrompt += addP;
    remaining -= addP;
  }

  return {
    inputTokens: effectivePrompt + knownTool,
    candidatesTokens: effectiveCandidates,
    thoughtsTokens: effectiveThoughts,
    residualTokens: remaining,
  };
}

export function calculateTextAttemptCostMicroUsd(attempt: RecordedTextAttempt): bigint {
  const rates = textRatesForModel(attempt.model);
  const counters = parseUsageMetadataCounters(attempt.usageMetadata);

  if (attempt.outcome === 'rejected' && !counters.anyPositive) {
    return ZERO_MICRO_USD;
  }

  const bounds = resolveGenerateContentUsageBounds({
    counters,
    promptUpperBound: attemptInputTokenUpperBound(attempt, TEXT_PROMPT_FRAMING_TOKEN_OVERHEAD),
    maxOutputTokens: MAX_TEXT_OUTPUT_TOKENS,
  });
  const outputTokens = bounds.candidatesTokens + bounds.thoughtsTokens + bounds.residualTokens;

  return (
    usdPerMillionToMicroUsd(bounds.inputTokens, rates.inputUsdPerMillion) +
    usdPerMillionToMicroUsd(outputTokens, rates.outputUsdPerMillion)
  );
}

export function calculateTextOperationCostMicroUsd({
  attempts,
  succeeded,
  fallbackModel,
  ceilingMicroUsd,
}: {
  attempts: RecordedTextAttempt[];
  succeeded: boolean;
  fallbackModel?: string;
  ceilingMicroUsd?: bigint;
}): bigint {
  if (attempts.length > 0) {
    return attempts.reduce(
      (sum, attempt) => sum + calculateTextAttemptCostMicroUsd(attempt),
      ZERO_MICRO_USD
    );
  }
  if (succeeded) {
    if (ceilingMicroUsd !== undefined) {
      return ceilingMicroUsd;
    }
    const model = fallbackModel ?? DEFAULT_GOOGLE_TEXT_MODEL;
    return estimateTextAttemptCeilingMicroUsd(model, DEFAULT_TEXT_PROMPT_TOKEN_BOUND);
  }
  return ZERO_MICRO_USD;
}

function readTrimmedEnv(name: string): string | undefined {
  const raw = process.env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function activeImageModelSelection(
  providerOverride?: EmojiProvider,
  branded = false,
  personal = false
): {
  provider: EmojiProvider;
  model: string;
  env: string;
} {
  // The server alone chooses the model of a personal picture; no setting and no request changes it.
  if (personal) {
    return { provider: 'gemini', model: PERSONAL_GOOGLE_IMAGE_MODEL, env: 'personal' };
  }
  const provider =
    providerOverride ?? (process.env.AI_PROVIDER === 'gpt-image' ? 'gpt-image' : 'gemini');
  if (provider === 'gpt-image') {
    const model = readTrimmedEnv('OPENAI_IMAGE_MODEL') ?? DEFAULT_OPENAI_IMAGE_MODEL;
    return { provider, model, env: 'OPENAI_IMAGE_MODEL' };
  }
  if (branded) return { provider, model: BRANDED_GOOGLE_IMAGE_MODEL, env: 'branded' };
  const googleModel = readTrimmedEnv('GOOGLE_IMAGE_MODEL');
  if (googleModel !== undefined) {
    return { provider, model: googleModel, env: 'GOOGLE_IMAGE_MODEL' };
  }
  const imagenModel = readTrimmedEnv('IMAGEN_MODEL');
  if (imagenModel !== undefined) {
    return { provider, model: imagenModel, env: 'IMAGEN_MODEL' };
  }
  return { provider, model: DEFAULT_GOOGLE_IMAGE_MODEL, env: 'GOOGLE_IMAGE_MODEL' };
}

export type ResolvedImagePricingConfig = {
  provider: EmojiProvider;
  model: string;
  env: string;
  spec: SupportedImageModelSpec;
  size?: string;
  quality?: string;
  imageSize?: string;
  aspectRatio?: string;
  outputCount: number;
  maxOutputTokens?: number;
  candidateCount?: number;
  maxPromptTokens: number;
  inputCeilingMicroUsd?: bigint;
  ceilingMicroUsd: bigint;
};

function assertValidOutputCount(outputCount: number, maxOutputCount: number, model: string): void {
  if (!Number.isSafeInteger(outputCount) || outputCount < 1 || outputCount > maxOutputCount) {
    throw new EmojiImageGenerationError(
      'configuration',
      `Invalid image output count ${String(outputCount)} for model "${model}": expected integer between 1 and ${maxOutputCount}`
    );
  }
}

export function resolveImagePricingConfig(options?: {
  provider?: EmojiProvider;
  model?: string;
  env?: string;
  size?: string;
  quality?: string;
  imageSize?: string;
  aspectRatio?: string;
  outputCount?: number;
  prompt?: string;
  maxPromptTokens?: number;
}): ResolvedImagePricingConfig {
  const active =
    options?.provider && options?.model
      ? {
          provider: options.provider,
          model: options.model,
          env:
            options.env ??
            (options.provider === 'gpt-image' ? 'OPENAI_IMAGE_MODEL' : 'GOOGLE_IMAGE_MODEL'),
        }
      : activeImageModelSelection();

  if (active.provider === 'gpt-image') {
    const isKnownUnboundedModel = (UNBOUNDED_OPENAI_IMAGE_MODELS as readonly string[]).includes(
      active.model
    );
    throw new AiCostUnboundedError({
      provider: 'gpt-image',
      env: active.env,
      message: isKnownUnboundedModel
        ? `Unbounded cost configuration for ${active.env} value "${active.model}": OpenAI images.generate provides no fixed per-image price or enforceable output-token ceiling`
        : `Invalid ${active.env} value "${active.model}": OpenAI images.generate has no verified fixed price or enforceable output-token ceiling`,
    });
  }

  const spec = SUPPORTED_IMAGE_MODEL_SPECS[active.model];
  if (!spec || spec.provider !== active.provider) {
    throw new EmojiImageGenerationError(
      'configuration',
      `Invalid ${active.env} value "${active.model}": expected a supported ${active.provider} image model with verified rates and a reservation estimate (${SUPPORTED_GOOGLE_IMAGE_MODELS.join(', ')})`
    );
  }

  const outputCount = options?.outputCount ?? DEFAULT_OUTPUT_COUNT;
  assertValidOutputCount(outputCount, spec.maxOutputCount, active.model);

  const maxPromptTokens =
    options?.prompt !== undefined
      ? promptTokenUpperBound(options.prompt, IMAGE_PROMPT_FRAMING_TOKEN_OVERHEAD)
      : (options?.maxPromptTokens ?? DEFAULT_IMAGE_PROMPT_TOKEN_BOUND);

  if (!Number.isSafeInteger(maxPromptTokens) || maxPromptTokens < 0) {
    throw new EmojiImageGenerationError(
      'configuration',
      `Invalid maxPromptTokens for model "${active.model}"`
    );
  }

  // Google generateContent image model
  const imageSize = options?.imageSize ?? spec.defaultImageSize;
  const aspectRatio = options?.aspectRatio ?? DEFAULT_GOOGLE_ASPECT_RATIO;
  const tokensPerImage = spec.imageSizeTokens[imageSize];
  if (tokensPerImage === undefined) {
    throw new EmojiImageGenerationError(
      'configuration',
      `Unsupported imageSize "${imageSize}" for model "${active.model}"`
    );
  }
  if (!spec.supportedAspectRatios.includes(aspectRatio)) {
    throw new EmojiImageGenerationError(
      'configuration',
      `Unsupported aspect ratio "${aspectRatio}" for model "${active.model}"`
    );
  }

  // Price the full output allowance at the higher image rate, including thinking.
  const inputCeilingMicroUsd = usdPerMillionToMicroUsd(maxPromptTokens, spec.inputUsdPerMillion);
  const ceilingMicroUsd =
    inputCeilingMicroUsd +
    usdPerMillionToMicroUsd(spec.maxOutputTokens, spec.imageOutputUsdPerMillion);

  return {
    ...active,
    spec,
    imageSize,
    aspectRatio,
    outputCount,
    maxOutputTokens: spec.maxOutputTokens,
    candidateCount: spec.candidateCount,
    maxPromptTokens,
    inputCeilingMicroUsd,
    ceilingMicroUsd,
  };
}

/** What every personal picture reserves, by text or by photo; no setting changes it. */
export const resolvePersonalImagePricing = () =>
  resolveImagePricingConfig({
    ...activeImageModelSelection(undefined, false, true),
    maxPromptTokens: PERSONAL_IMAGE_PROMPT_TOKEN_BOUND,
  });

export function estimateImageCallCeilingMicroUsd(options?: {
  provider?: EmojiProvider;
  model?: string;
  size?: string;
  quality?: string;
  imageSize?: string;
  aspectRatio?: string;
  outputCount?: number;
  prompt?: string;
  maxPromptTokens?: number;
}): bigint {
  return resolveImagePricingConfig(options).ceilingMicroUsd;
}

/** The largest number of the bigint column that holds a cost. */
const MAX_RECORDED_MICRO_USD = BigInt('9223372036854775807');

export type ImageCallCost =
  /** Nothing was sent. */
  | { state: 'cancelled' }
  /** Reported cost, a proven zero, or an upper estimate of Vertex input. */
  | { state: 'settled'; costMicroUsd: bigint; billed: boolean; estimatedInput?: true }
  /** Sent, and nobody can say what it cost: the full reservation is recorded. */
  | { state: 'unknown' };

/**
 * What the end of a picture call proves about its cost, by Google's own table
 * (https://ai.google.dev/gemini-api/docs/billing#am-i-charged-for-failed-requests). The table says
 * nothing about another provider: there only a refusal for quota or access is free, and every other
 * end costs the full reservation.
 */
export function proveImageCallCost({
  recorder: { imageAttempts, imageRequestSent },
  finished,
  inputCeilingMicroUsd,
}: {
  recorder: Pick<AiUsageRecorder, 'imageAttempts' | 'imageRequestSent'>;
  finished: 'result' | 'error' | 'timeout';
  inputCeilingMicroUsd?: bigint;
}): ImageCallCost {
  if (imageAttempts.length === 0) {
    return finished === 'error' && !imageRequestSent
      ? { state: 'cancelled' }
      : { state: 'unknown' };
  }
  let costMicroUsd = ZERO_MICRO_USD;
  let billed = false;
  let estimatedInput = false;
  for (const attempt of imageAttempts) {
    if (attempt.outcome === 'ok') billed = true;
    if (
      attempt.provider === 'gemini' &&
      attempt.googleVertex &&
      attempt.outcome === 'ok' &&
      attempt.httpStatus === 200 &&
      attempt.blockedPrompt &&
      !attempt.otherPartsCount &&
      !attempt.finalImagePartsCount &&
      !attempt.finalTextPartsCount &&
      attempt.googleUsageMetadata === undefined &&
      inputCeilingMicroUsd !== undefined
    ) {
      costMicroUsd += inputCeilingMicroUsd;
      estimatedInput = true;
      continue;
    }
    const cost = attempt.provider === 'gemini' ? googleImageCost(attempt) : otherImageCost(attempt);
    if (cost === undefined) return { state: 'unknown' };
    costMicroUsd += cost;
  }
  if (costMicroUsd > MAX_RECORDED_MICRO_USD) return { state: 'unknown' };
  return {
    state: 'settled',
    costMicroUsd,
    billed,
    ...(estimatedInput && { estimatedInput: true }),
  };
}

const otherImageCost = ({ outcome }: RecordedImageAttempt) =>
  outcome === 'rejected' ? ZERO_MICRO_USD : undefined;

const USAGE_COUNTS = [
  'promptTokenCount',
  'toolUsePromptTokenCount',
  'candidatesTokenCount',
  'thoughtsTokenCount',
  'totalTokenCount',
] as const satisfies readonly (keyof GoogleUsageMetadataLike)[];

/** The breakdowns of a report by modality, each with the count that it breaks down. */
const USAGE_BREAKDOWNS = {
  promptTokensDetails: 'promptTokenCount',
  toolUsePromptTokensDetails: 'toolUsePromptTokenCount',
  candidatesTokensDetails: 'candidatesTokenCount',
  cacheTokensDetails: 'cachedContentTokenCount',
} as const satisfies Partial<Record<keyof GoogleUsageMetadataLike, keyof GoogleUsageMetadataLike>>;

/** Counts that are a part of the prompt. They change no price: the whole prompt has the full rate. */
const PARTS_OF_PROMPT = ['cachedContentTokenCount', 'initialPromptTokenCount'] as const;

/** Our rates are those of the standard tier on demand. Any other value, also an unknown one, has none. */
const OUR_TIER = /^(SERVICE_TIER_)?(UNSPECIFIED|STANDARD)$/i;
const OUR_TRAFFIC = /^(TRAFFIC_TYPE_UNSPECIFIED|ON_DEMAND)$/i;
const isAbsentOr = (listed: RegExp, value: unknown) =>
  value == null || (typeof value === 'string' && listed.test(value));

export const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether a value is one of the names of a list that is complete by a type of the SDK. */
export const isListed = (list: object, value: unknown) =>
  typeof value === 'string' && Object.hasOwn(list, value);

const MODALITIES: Record<`${MediaModality}`, true> = {
  MODALITY_UNSPECIFIED: true,
  TEXT: true,
  IMAGE: true,
  VIDEO: true,
  AUDIO: true,
  DOCUMENT: true,
};

const ENTRY_FIELDS: Record<keyof ModalityTokenCount, true> = { modality: true, tokenCount: true };
/** The known fields of a report, and of the entries of its breakdowns; complete by the types of the SDK. */
const USAGE_FIELDS: Record<keyof GenerateContentResponseUsageMetadata, true | typeof ENTRY_FIELDS> &
  Record<keyof typeof USAGE_BREAKDOWNS, typeof ENTRY_FIELDS> = {
  promptTokenCount: true,
  candidatesTokenCount: true,
  thoughtsTokenCount: true,
  toolUsePromptTokenCount: true,
  totalTokenCount: true,
  promptTokensDetails: ENTRY_FIELDS,
  toolUsePromptTokensDetails: ENTRY_FIELDS,
  candidatesTokensDetails: ENTRY_FIELDS,
  cachedContentTokenCount: true,
  cacheTokensDetails: ENTRY_FIELDS,
  initialPromptTokenCount: true,
  serviceTier: true,
  trafficType: true,
};

type KnownFields = { [name: string]: true | KnownFields };
/** Whether a field that is there is not known, also in an entry of a list. What is malformed has none. */
const hasUnknownField = (value: unknown, known: KnownFields): boolean =>
  isObject(value) &&
  Object.entries(value).some(([name, field]) => {
    if (field == null) return false;
    if (!Object.hasOwn(known, name)) return true;
    const inEntry = known[name];
    return (
      inEntry !== true &&
      Array.isArray(field) &&
      field.some((entry) => hasUnknownField(entry, inEntry))
    );
  });

/** Google has reported something about a picture that the proof of its cost does not read. */
export const hasUnknownImageUsage = ({ imageAttempts }: Pick<AiUsageRecorder, 'imageAttempts'>) =>
  imageAttempts.some(({ googleUsageMetadata }) =>
    hasUnknownField(googleUsageMetadata, USAGE_FIELDS)
  );

/** The tokens that a breakdown names, without those of `except`; undefined when it is malformed. */
function namedTokens(breakdown: unknown, except?: 'IMAGE' | 'TEXT'): number | undefined {
  if (breakdown === undefined) return 0;
  if (!Array.isArray(breakdown)) return undefined;
  let sum = 0;
  for (const entry of breakdown) {
    const tokens = safeNonNegativeInt(entry?.tokenCount);
    if (tokens === undefined) return undefined;
    if (entry.modality != null && !isListed(MODALITIES, entry.modality)) return undefined;
    if (except === undefined || entry.modality !== except) sum += tokens;
  }
  return sum;
}

/**
 * Whether the known fields of a report agree with each other; an absent report does. A field that we
 * do not know is no objection, only a code in the log (`hasUnknownImageUsage`): the SDK passes the
 * report through as it came, so a new field of Google would else make every picture cost its full
 * reservation.
 */
function agreesWithItself(report: GoogleUsageMetadataLike | undefined): boolean {
  const countOf = (name: keyof GoogleUsageMetadataLike) => safeNonNegativeInt(report?.[name]) ?? 0;
  if (!isAbsentOr(OUR_TIER, report?.serviceTier)) return false;
  if (!isAbsentOr(OUR_TRAFFIC, report?.trafficType)) return false;
  for (const name of PARTS_OF_PROMPT) {
    if (report?.[name] === undefined) continue;
    const tokens = safeNonNegativeInt(report[name]);
    if (tokens === undefined || tokens > countOf('promptTokenCount')) return false;
  }
  // A breakdown may leave tokens out, but it may not name more than its count.
  return Object.entries(USAGE_BREAKDOWNS).every(([breakdown, count]) => {
    const tokens = namedTokens(report?.[breakdown as keyof typeof USAGE_BREAKDOWNS]);
    return tokens !== undefined && tokens <= countOf(count);
  });
}

function googleImageCost(attempt: RecordedImageAttempt): bigint | undefined {
  if (attempt.outcome !== 'ok') {
    return attempt.httpStatus === undefined ? undefined : ZERO_MICRO_USD;
  }
  // Every part that came must be in the counts, and only pictures alone or texts alone can be matched
  // to them. AI Studio is reported to leave a draft picture out of the candidates and of the total
  // (https://github.com/BerriAI/litellm/pull/52702).
  const { finalImagePartsCount: images = 0, finalTextPartsCount: texts = 0 } = attempt;
  if (attempt.otherPartsCount || (images > 0 && texts > 0)) return undefined;

  const report = attempt.googleUsageMetadata;
  if (!agreesWithItself(report)) return undefined;
  const present = USAGE_COUNTS.filter((name) => report?.[name] !== undefined);
  if (present.length === 0)
    return attempt.blockedPrompt && !attempt.googleVertex ? ZERO_MICRO_USD : undefined;
  if (present.some((name) => safeNonNegativeInt(report?.[name]) === undefined)) return undefined;

  // Google defines the total as the sum of the other four. Only when it is, a part that the report
  // leaves out is nothing; a total that differs proves no part.
  const [prompt, tool, candidates, thoughts, total] = USAGE_COUNTS.map(
    (name) => safeNonNegativeInt(report?.[name]) ?? 0
  );
  if (prompt === 0 || total !== prompt + tool + candidates + thoughts) return undefined;

  // Google does not say whether the tokens of a candidate hold its thoughts, so they may.
  if ((attempt.candidateTokensSum ?? 0) > candidates + thoughts) return undefined;

  const spec = SUPPORTED_IMAGE_MODEL_SPECS[attempt.model];
  const tokensPerImage = spec?.imageSizeTokens[attempt.imageSize ?? spec.defaultImageSize];
  if (!tokensPerImage) return undefined;
  if (candidates < images * tokensPerImage || (texts > 0 && candidates === 0)) return undefined;
  // What is named as something else must not need the tokens of what came. Beside pictures there may be
  // a rest that is no part; beside texts there is none.
  const others = namedTokens(report?.candidatesTokensDetails, texts > 0 ? 'TEXT' : 'IMAGE') ?? 0;
  const rest = texts > 0 ? 0 : candidates - images * tokensPerImage;
  if (others > rest) return undefined;

  // Here an answer with a text has only texts. Every other one is charged at the rate of pictures.
  const candidatesRate = texts > 0 ? spec.textOutputUsdPerMillion : spec.imageOutputUsdPerMillion;
  return (
    usdPerMillionToMicroUsd(prompt + tool, spec.inputUsdPerMillion) +
    usdPerMillionToMicroUsd(candidates, candidatesRate) +
    usdPerMillionToMicroUsd(thoughts, spec.textOutputUsdPerMillion)
  );
}
