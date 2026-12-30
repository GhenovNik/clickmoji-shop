import type {
  Blob,
  BlockedReason,
  Candidate,
  Content,
  FinishReason,
  GenerateContentParameters,
  GenerateContentResponse,
  GenerateContentResponsePromptFeedback,
  GoogleGenAI,
  Part,
} from '@google/genai';
import OpenAI from 'openai';
import { defaultLocale, type Locale } from '@/i18n/config';
import { AI_INPUT_LIMITS, AiInputTooLargeError } from '@/lib/ai-input-validation';
import {
  activeImageModelSelection,
  REFERENCE_TOKEN_BOUND,
  DEFAULT_GOOGLE_IMAGE_MODEL,
  IMAGE_PROMPT_FRAMING_TOKEN_OVERHEAD,
  isListed,
  isObject,
  markImageRequestSent,
  promptTokenUpperBound,
  recordImageProviderAttempt,
  resolveImagePricingConfig,
  safeNonNegativeInt,
  SUPPORTED_GOOGLE_IMAGE_MODELS,
  type ResolvedImagePricingConfig,
} from '@/lib/ai-pricing';
import { getActiveAiQuotaContext } from '@/lib/ai-quota-context';
import { decodeGeneratedImage } from './emoji-image-format';
import {
  createGoogleKeyClient,
  createGoogleVertexClient,
  logVertexModelRejection,
  readGoogleAiAccess,
  type GoogleAiAccess,
} from './google-ai-access';
import {
  classifyProviderFailure,
  providerHttpStatus,
  EmojiImageGenerationError,
  EmojiProviderUnavailableError,
  type EmojiProvider,
} from '@/lib/services/emoji-errors';
import {
  BRAND_PROMPT_VERSION,
  EMOJI_GENERATION_PROMPT_VERSION,
  EMOJI_GENERATION_TRANSPARENT_PROMPT_VERSION,
  getEmojiGenerationPrompt,
  type EmojiGenerationPromptVersion,
} from '@/lib/prompts/emoji-generation';
import {
  getPersonalPhotoPrompt,
  getPersonalTextPrompt,
  PERSONAL_PHOTO_PROMPT_VERSION,
  PERSONAL_TEXT_PROMPT_VERSION,
  type PersonalPromptVersion,
} from '@/lib/prompts/personal-emoji';

export const GOOGLE_IMAGE_MODEL_ENV = 'GOOGLE_IMAGE_MODEL';
export const IMAGEN_MODEL_ENV = 'IMAGEN_MODEL';
export const OPENAI_IMAGE_MODEL_ENV = 'OPENAI_IMAGE_MODEL';

export { DEFAULT_GOOGLE_IMAGE_MODEL };
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-2.5-flare';

const GOOGLE_IMAGE_ASPECT_RATIO = '1:1';
const IMAGE_OUTPUT_COUNT = 1;
const OPENAI_IMAGE_SIZE = '1024x1024';
const OPENAI_IMAGE_QUALITY = 'medium';
const OPENAI_IMAGE_BACKGROUND = 'transparent';

// Values verified against the installed @google/genai FinishReason enum.
const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

type GenerateImageInput = {
  branded?: boolean;
  /** A personal picture of a person: its model and its prompts are its own. */
  personal?: boolean;
  /** The language of the prompt of a personal picture by name. */
  locale?: Locale;
  referenceJpeg?: string;
  productName: string;
  description?: string;
  apiKey?: string;
  googleClient?: GoogleImageClient;
};

type GenerateImageWithModelInput = GenerateImageInput & {
  model: string;
  pricing: ResolvedImagePricingConfig;
};

type GeneratedImage = {
  imageBuffer: Buffer;
  model: string;
  prompt: string;
  promptVersion: EmojiGenerationPromptVersion | PersonalPromptVersion;
};

export type GoogleImageClient = Pick<GoogleGenAI, 'models'>;
export type OpenAIImageClient = Pick<OpenAI, 'images'>;

/**
 * SDK clients are injectable so callers outside a request (the AGE-347 paid probe) can own
 * transport options such as retries and timeouts without changing the request contract.
 */
export type EmojiImageClientFactory = {
  createGoogleClient?: (options: { apiKey: string }) => GoogleImageClient;
  createOpenAIClient?: (options: { apiKey: string }) => OpenAIImageClient;
};

type ResolvedClientFactory = Required<EmojiImageClientFactory>;

const DEFAULT_CLIENT_FACTORY: ResolvedClientFactory = {
  createGoogleClient: createGoogleKeyClient,
  // Disable OpenAI SDK implicit retries (default maxRetries=2) so one reservation = at most one HTTP call.
  createOpenAIClient: ({ apiKey }) => new OpenAI({ apiKey, maxRetries: 0 }),
};

function resolveClientFactory(factory?: EmojiImageClientFactory): ResolvedClientFactory {
  return {
    createGoogleClient: factory?.createGoogleClient ?? DEFAULT_CLIENT_FACTORY.createGoogleClient,
    createOpenAIClient: factory?.createOpenAIClient ?? DEFAULT_CLIENT_FACTORY.createOpenAIClient,
  };
}

/**
 * FR-9: no client is created for a key that is unset, empty or whitespace only. The value itself is
 * passed to the SDK unchanged.
 */
function requireProviderApiKey({
  apiKey,
  provider,
  model,
}: {
  apiKey: string;
  provider: EmojiProvider;
  model: string;
}) {
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new EmojiProviderUnavailableError({ reason: 'missing-key', provider, model });
  }
}

function assertPromptAndContextBounds({
  referenceTokens = 0,
  prompt,
  provider,
  model,
  size,
  quality,
  imageSize,
  aspectRatio,
  outputCount,
  maxOutputTokens,
  candidateCount,
}: {
  referenceTokens?: number;
  prompt: string;
  provider: EmojiProvider;
  model: string;
  size?: string;
  quality?: string;
  imageSize?: string;
  aspectRatio?: string;
  outputCount: number;
  maxOutputTokens?: number;
  candidateCount?: number;
}): number {
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (
    prompt.length > AI_INPUT_LIMITS.MAX_IMAGE_PROMPT_CHARS ||
    promptBytes > AI_INPUT_LIMITS.MAX_IMAGE_PROMPT_BYTES
  ) {
    throw new AiInputTooLargeError('Image AI prompt exceeds maximum length');
  }

  const quotaCtx = getActiveAiQuotaContext();
  if (quotaCtx?.kind === 'image' && quotaCtx.imageBounds) {
    const promptTokens = promptTokenUpperBound(prompt, IMAGE_PROMPT_FRAMING_TOKEN_OVERHEAD);
    if (promptTokens + referenceTokens > quotaCtx.imageBounds.maxPromptTokens) {
      throw new AiInputTooLargeError('Image AI prompt exceeds reserved monthly budget bound');
    }
    if (
      quotaCtx.imageBounds.provider !== provider ||
      quotaCtx.imageBounds.model !== model ||
      quotaCtx.imageBounds.size !== size ||
      quotaCtx.imageBounds.quality !== quality ||
      quotaCtx.imageBounds.imageSize !== imageSize ||
      quotaCtx.imageBounds.aspectRatio !== aspectRatio ||
      quotaCtx.imageBounds.outputCount !== outputCount ||
      quotaCtx.imageBounds.maxOutputTokens !== maxOutputTokens ||
      quotaCtx.imageBounds.candidateCount !== candidateCount
    ) {
      throw new EmojiImageGenerationError(
        'configuration',
        `Image provider configuration (${provider}/${model}) does not match reserved budget bounds`
      );
    }
  }

  return promptBytes;
}

/**
 * FR-9 + FR-6: one SDK call per generation, no retry of our own. A quota or auth failure becomes a
 * typed `EmojiProviderUnavailableError`; every other SDK failure is rethrown unchanged, and the SDK
 * error itself is not attached to the typed error so it cannot reach a server log.
 */
async function callProviderSdk<T>(
  attemptMeta: {
    provider: EmojiProvider;
    model: string;
    promptChars: number;
    promptBytes: number;
    size?: string;
    quality?: string;
    imageSize?: string;
    aspectRatio?: string;
    outputCount: number;
  },
  operation: () => Promise<T>,
  extractUsage?: (result: T) => {
    googleUsageMetadata?: GenerateContentResponse['usageMetadata'];
    openaiUsage?: OpenAI.Images.ImagesResponse['usage'];
    outputCount?: number;
    finalImagePartsCount?: number;
    finalTextPartsCount?: number;
    otherPartsCount?: number;
    candidateTokensSum?: number;
    blockedPrompt?: boolean;
    googleVertex?: boolean;
    httpStatus?: number;
  },
  onFailure?: (error: unknown) => void
): Promise<T> {
  try {
    markImageRequestSent();
    const result = await operation();
    recordImageProviderAttempt({
      ...attemptMeta,
      outcome: 'ok',
      ...extractUsage?.(result),
    });
    return result;
  } catch (error) {
    onFailure?.(error);
    const reason = classifyProviderFailure(error);
    recordImageProviderAttempt({
      ...attemptMeta,
      outcome: reason ? 'rejected' : 'error',
      httpStatus: providerHttpStatus(error),
    });
    if (reason) {
      throw new EmojiProviderUnavailableError({
        reason,
        provider: attemptMeta.provider,
        model: attemptMeta.model,
      });
    }
    throw error;
  }
}

function readModelEnv(name: string): string | undefined {
  const raw = process.env[name];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function classifyFinishReason(finishReason: string | undefined) {
  if (finishReason === undefined || finishReason === 'STOP') {
    return;
  }
  if (BLOCKED_FINISH_REASONS.has(finishReason)) {
    throw new EmojiImageGenerationError(
      'blocked',
      `Emoji image generation blocked (finishReason=${finishReason})`
    );
  }
  throw new EmojiImageGenerationError(
    'incomplete',
    `Emoji image generation incomplete (finishReason=${finishReason})`
  );
}

type Check = (value: unknown) => boolean;
const isString: Check = (value) => typeof value === 'string';
const isNumber: Check = (value) => typeof value === 'number';
const isEmptyList: Check = (value) => Array.isArray(value) && value.length === 0;

/** The names of the fields that are there; an optional field that is null is absent. */
const fieldsOf = (value: object) =>
  Object.entries(value).flatMap(([name, field]) => (field == null ? [] : [name]));

/**
 * An object whose fields are all known and have the type, or a value of the list, that the SDK names.
 * Also false, 0 and an empty string are there, so they are not taken for an absent field.
 */
const hasShape = (value: unknown, fields: Record<string, Check>) =>
  isObject(value) &&
  Object.entries(value).every(
    ([name, field]) => field == null || (Object.hasOwn(fields, name) && fields[name](field))
  );

const isFilledString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/** `displayName` comes only with prompts and tools, so it is not one of a picture that was made. */
const PICTURE_FIELDS: Record<Exclude<keyof Blob, 'displayName'>, Check> = {
  data: isFilledString,
  mimeType: (value) => isFilledString(value) && value.startsWith('image/'),
};

/**
 * Only a listed shape is a final picture or a final text; also a field that we do not know makes it
 * something else. By the types of `@google/genai` a signature is no content when it is a string, and
 * neither is `thought` when it is false.
 */
function kindOfPart(part: Part) {
  const content = fieldsOf(part ?? {}).filter(
    (name) =>
      !(name === 'thoughtSignature' && typeof part.thoughtSignature === 'string') &&
      !(name === 'thought' && part.thought === false)
  );
  if (content.length !== 1) return 'otherPartsCount';
  if (content[0] === 'text' && isFilledString(part.text)) return 'finalTextPartsCount';
  const { inlineData } = part;
  const isPicture =
    content[0] === 'inlineData' &&
    hasShape(inlineData, PICTURE_FIELDS) &&
    inlineData?.data != null &&
    inlineData.mimeType != null;
  return isPicture ? 'finalImagePartsCount' : 'otherPartsCount';
}

// The tables below are complete by the types of the SDK: a new field or value of it fails the
// typecheck. What the price does not read is checked only at its top.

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
/** Protobuf writes a double that is no finite number as a string. */
const DOUBLES_AS_STRINGS = { NaN: true, Infinity: true, '-Infinity': true };

const CANDIDATE_FIELDS: Record<keyof Candidate, Check> = {
  content: (value) => hasShape(value, CONTENT_FIELDS),
  citationMetadata: isObject,
  finishMessage: isString,
  tokenCount: (value) => safeNonNegativeInt(value) !== undefined,
  finishReason: (value) => isListed(FINISH_REASONS, value),
  groundingMetadata: isObject,
  avgLogprobs: (value) => isNumber(value) || isListed(DOUBLES_AS_STRINGS, value),
  index: isNumber,
  logprobsResult: isObject,
  safetyRatings: Array.isArray,
  urlContextMetadata: isObject,
  continuationToken: isString,
};
const CONTENT_FIELDS: Record<keyof Content, Check> = { parts: Array.isArray, role: isString };

/** Only a reason that is true makes an answer without a report free: the prompt was blocked. */
const BLOCKED_REASONS: Record<`${BlockedReason}`, boolean> = {
  BLOCKED_REASON_UNSPECIFIED: false,
  SAFETY: true,
  OTHER: true,
  BLOCKLIST: true,
  PROHIBITED_CONTENT: true,
  IMAGE_SAFETY: true,
  MODEL_ARMOR: true,
  JAILBREAK: true,
};
const FEEDBACK_FIELDS: Record<keyof GenerateContentResponsePromptFeedback, Check> = {
  blockReason: (value) => isListed(BLOCKED_REASONS, value),
  blockReasonMessage: isString,
  safetyRatings: Array.isArray,
};

/** Without the getters of the answer. */
const ANSWER_FIELDS: Record<
  Exclude<
    keyof GenerateContentResponse,
    | 'text'
    | 'data'
    | 'functionCalls'
    | 'executableCode'
    | 'codeExecutionResult'
    | 'initialPromptTokenCount'
  >,
  Check
> = {
  sdkHttpResponse: isObject,
  candidates: Array.isArray,
  createTime: isString,
  // A history means more requests than one, and the report is only of the last one.
  automaticFunctionCallingHistory: isEmptyList,
  modelVersion: isString,
  promptFeedback: (value) => hasShape(value, FEEDBACK_FIELDS),
  responseId: isString,
  // Its fields are read with the price; one that we do not know is no objection there.
  usageMetadata: isObject,
  modelStatus: isObject,
};

/** What came in an answer: final pictures, final texts, and all that is not surely one of them. */
function countParts(response: GenerateContentResponse) {
  const counts = {
    finalImagePartsCount: 0,
    finalTextPartsCount: 0,
    otherPartsCount: 0,
    candidateTokensSum: 0,
  };
  if (response == null) return counts;
  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  // By the types a prompt is blocked only when no candidate came.
  const isBlockedBeside = candidates.length > 0 && response.promptFeedback?.blockReason != null;
  if (!hasShape(response, ANSWER_FIELDS) || isBlockedBeside) counts.otherPartsCount += 1;
  for (const candidate of candidates) {
    if (!hasShape(candidate, CANDIDATE_FIELDS)) {
      counts.otherPartsCount += 1;
      continue;
    }
    // A picture that Google refuses comes without content, or with a content without parts.
    const parts = candidate.content?.parts ?? [];
    // One refused candidate has no parts. Beside another one nobody can say what it cost.
    if (parts.length === 0 && candidates.length > 1) counts.otherPartsCount += 1;
    counts.candidateTokensSum += candidate.tokenCount ?? 0;
    for (const part of parts) counts[kindOfPart(part)] += 1;
  }
  return counts;
}

/** A candidate beside the reason makes the answer one that proves nothing (`countParts`). */
const isBlockedPrompt = (response: GenerateContentResponse) =>
  Object.entries(BLOCKED_REASONS).some(
    ([reason, blocked]) => blocked && reason === response?.promptFeedback?.blockReason
  );

function readBlockedPromptReason(response: GenerateContentResponse) {
  const blockReason = response?.promptFeedback?.blockReason;
  return blockReason ? String(blockReason) : 'none';
}

async function readGenerateContentImage(response: GenerateContentResponse): Promise<Buffer> {
  const candidates = response?.candidates;
  if (!candidates?.length) {
    throw new EmojiImageGenerationError(
      'blocked-prompt',
      `Emoji image generation blocked-prompt (blockReason=${readBlockedPromptReason(response)})`
    );
  }

  const candidate = candidates[0];
  classifyFinishReason(candidate?.finishReason as string | undefined);

  const parts = candidate?.content?.parts ?? [];
  const finalImageParts = parts.filter((part) => part?.inlineData && part.thought !== true);
  const firstImagePart = finalImageParts[0];
  if (!firstImagePart) {
    throw new EmojiImageGenerationError(
      'no-image',
      'Emoji image generation no-image: response has no final image part'
    );
  }

  const inlineData = firstImagePart.inlineData;
  return (await decodeGeneratedImage(inlineData?.data, inlineData?.mimeType)).png;
}

/** One Google image SDK attempt; reusable by offline batch tooling. No retries or pricing policy. */
export function createGoogleImageGenerator(access: GoogleAiAccess) {
  if (access.mode === 'api-key') {
    const client = createGoogleKeyClient(access);
    return (request: GenerateContentParameters) => callGoogleImageSdk(client, request);
  }
  return {
    async prepare() {
      const client = await createGoogleVertexClient(access);
      return async (request: GenerateContentParameters) => {
        try {
          return await callGoogleImageSdk(client, request);
        } catch (error) {
          if (SUPPORTED_GOOGLE_IMAGE_MODELS.includes(request.model)) {
            logVertexModelRejection(error, request.model);
          }
          throw error;
        }
      };
    },
  };
}

function callGoogleImageSdk(client: GoogleImageClient, request: GenerateContentParameters) {
  return client.models.generateContent(request);
}

async function generateWithGoogleGenerateContent({
  productName,
  branded,
  personal,
  locale = defaultLocale,
  referenceJpeg,
  description,
  apiKey,
  googleClient,
  model,
  pricing,
  clients,
}: GenerateImageWithModelInput & { clients: ResolvedClientFactory }): Promise<GeneratedImage> {
  const access = googleClient ? undefined : readGoogleAiAccess('image', apiKey);
  if (!googleClient && !access) {
    throw new EmojiProviderUnavailableError({ reason: 'missing-key', provider: 'gemini', model });
  }
  const present = branded || referenceJpeg ? BRAND_PROMPT_VERSION : EMOJI_GENERATION_PROMPT_VERSION;
  const own = referenceJpeg ? PERSONAL_PHOTO_PROMPT_VERSION : PERSONAL_TEXT_PROMPT_VERSION;
  const promptVersion = personal ? own : present;
  const personalPrompt = () =>
    referenceJpeg
      ? getPersonalPhotoPrompt(productName)
      : getPersonalTextPrompt(productName, locale);
  const prompt = personal
    ? personalPrompt()
    : getEmojiGenerationPrompt(productName, description, present);
  const referenceTokens = referenceJpeg ? REFERENCE_TOKEN_BOUND : 0;
  const { abortSignal, imageSendDeadlineMs } = getActiveAiQuotaContext() ?? {};
  const promptBytes = assertPromptAndContextBounds({
    prompt,
    referenceTokens,
    provider: 'gemini',
    model,
    imageSize: pricing.imageSize,
    aspectRatio: pricing.aspectRatio,
    outputCount: pricing.outputCount,
    maxOutputTokens: pricing.maxOutputTokens,
    candidateCount: pricing.candidateCount,
  });
  let ai = googleClient;
  if (access?.mode === 'api-key') ai = clients.createGoogleClient({ apiKey: access.apiKey });
  else if (access) {
    try {
      ai = await createGoogleVertexClient(access, abortSignal, imageSendDeadlineMs);
    } catch {
      throw new EmojiProviderUnavailableError({ reason: 'auth', provider: 'gemini', model });
    }
  }
  if (!ai)
    throw new EmojiProviderUnavailableError({ reason: 'missing-key', provider: 'gemini', model });
  const client = ai;
  const vertex = access?.mode !== 'api-key';
  let httpStatus: number | undefined;

  const response = await callProviderSdk(
    {
      provider: 'gemini',
      model,
      promptChars: prompt.length,
      promptBytes: promptBytes + referenceTokens,
      imageSize: pricing.imageSize,
      aspectRatio: pricing.aspectRatio,
      outputCount: pricing.outputCount,
    },
    () =>
      callGoogleImageSdk(client, {
        model,
        contents: referenceJpeg
          ? [{ text: prompt }, { inlineData: { mimeType: 'image/jpeg', data: referenceJpeg } }]
          : prompt,
        config: {
          // The SDK exposes headers on GenerateContentResponse, but drops the status.
          ...(vertex && {
            httpOptions: {
              fetch: async (input, init) => {
                const response = await fetch(input, init);
                httpStatus = response.status;
                return response;
              },
            },
          }),
          candidateCount: pricing.candidateCount,
          responseModalities: ['IMAGE'],
          imageConfig: {
            aspectRatio: GOOGLE_IMAGE_ASPECT_RATIO,
            ...(pricing.spec.explicitImageSize && { imageSize: pricing.imageSize }),
          },
          ...(abortSignal && { abortSignal }),
        },
      }),
    (res) => {
      return {
        googleUsageMetadata: res?.usageMetadata,
        ...countParts(res),
        blockedPrompt: isBlockedPrompt(res),
        ...(vertex && { googleVertex: true, httpStatus }),
      };
    },
    vertex ? (error) => logVertexModelRejection(error, model) : undefined
  );

  return {
    imageBuffer: await readGenerateContentImage(response),
    model,
    prompt,
    promptVersion,
  };
}

export async function generateWithGoogleImage(
  input: GenerateImageInput,
  clientFactory?: EmojiImageClientFactory
): Promise<GeneratedImage> {
  const clients = resolveClientFactory(clientFactory);
  const { env, model } = activeImageModelSelection(
    'gemini',
    input.branded || !!input.referenceJpeg,
    input.personal
  );

  // Model and request bounds are validated against verified pricing before any client or request.
  const pricing = resolveImagePricingConfig({
    provider: 'gemini',
    model,
    env,
    aspectRatio: GOOGLE_IMAGE_ASPECT_RATIO,
    outputCount: IMAGE_OUTPUT_COUNT,
  });
  const modelInput = { ...input, model, pricing, clients };

  return generateWithGoogleGenerateContent(modelInput);
}

export async function generateWithOpenAI(
  { productName, description, apiKey }: GenerateImageInput & { apiKey: string },
  clientFactory?: EmojiImageClientFactory
): Promise<GeneratedImage> {
  const clients = resolveClientFactory(clientFactory);
  const prompt = getEmojiGenerationPrompt(
    productName,
    description,
    EMOJI_GENERATION_TRANSPARENT_PROMPT_VERSION
  );

  // Model and request bounds are validated against verified pricing before any client or request.
  const model = readModelEnv(OPENAI_IMAGE_MODEL_ENV) ?? DEFAULT_OPENAI_IMAGE_MODEL;
  const pricing = resolveImagePricingConfig({
    provider: 'gpt-image',
    model,
    env: OPENAI_IMAGE_MODEL_ENV,
    size: OPENAI_IMAGE_SIZE,
    quality: OPENAI_IMAGE_QUALITY,
    outputCount: IMAGE_OUTPUT_COUNT,
  });
  requireProviderApiKey({ apiKey, provider: 'gpt-image', model });
  const promptBytes = assertPromptAndContextBounds({
    prompt,
    provider: 'gpt-image',
    model,
    size: pricing.size,
    quality: pricing.quality,
    outputCount: pricing.outputCount,
  });
  const openai = clients.createOpenAIClient({ apiKey });

  const result = await callProviderSdk(
    {
      provider: 'gpt-image',
      model,
      promptChars: prompt.length,
      promptBytes,
      size: pricing.size,
      quality: pricing.quality,
      outputCount: pricing.outputCount,
    },
    () =>
      openai.images.generate({
        model: model as OpenAI.ImageModel,
        prompt,
        size: OPENAI_IMAGE_SIZE,
        quality: OPENAI_IMAGE_QUALITY as 'medium',
        background: OPENAI_IMAGE_BACKGROUND as 'transparent',
      }),
    (res) => ({ openaiUsage: res?.usage })
  );

  const imageBase64 = result.data?.[0]?.b64_json;
  if (!imageBase64) {
    throw new Error('No image data from GPT Image');
  }

  const { png: imageBuffer } = await decodeGeneratedImage(
    imageBase64,
    result.output_format ? `image/${result.output_format}` : undefined
  );

  return {
    imageBuffer,
    model,
    prompt,
    promptVersion: EMOJI_GENERATION_TRANSPARENT_PROMPT_VERSION,
  };
}
