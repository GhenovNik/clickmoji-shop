import { UTApi } from 'uploadthing/server';
import type { Locale } from '@/i18n/config';
import { AI_INPUT_LIMITS, AiInputTooLargeError } from '@/lib/ai-input-validation';
import { OperatorError } from '@/lib/operator-error';
import {
  generateWithGoogleImage,
  generateWithOpenAI,
  type EmojiImageClientFactory,
} from '@/lib/services/emoji-image-adapters';
import { NORMALIZED_EMOJI_MIME, normalizeEmojiImage } from '@/lib/services/emoji-image-normalize';
import { getEmojiGenerationCacheKey } from '@/lib/prompts/emoji-generation';
import type { EmojiProvider } from '@/lib/services/emoji-errors';

export type { EmojiProvider };

type GenerateEmojiImageOptions = {
  productName: string;
  description?: string;
  branded?: boolean;
  /**
   * Always Google, always the model of personal pictures and its own prompt, whatever the settings say.
   * `productName` is then what the person wrote: a name, or the hint of a photo, which may be empty.
   */
  personal?: boolean;
  /** The language of the prompt of a personal picture by name; the other prompts have one. */
  locale?: Locale;
  referenceJpeg?: string;
  provider?: string;
  clients?: EmojiImageClientFactory;
};

type UploadEmojiImageOptions = {
  imageBuffer: Buffer;
  productName?: string;
  utapi?: UTApi;
  /** Asked after the picture is normalized, right before the upload; refuses by throwing. */
  beforeUpload?: () => Promise<void>;
};

function getProvider(value?: string): EmojiProvider {
  return value === 'gpt-image' ? 'gpt-image' : 'gemini';
}

function emojiFileName(productName?: string) {
  const slug = productName?.toLowerCase().trim().replace(/\s+/g, '-') || 'product';
  return `ai-emoji-${slug}-${Date.now()}.webp`;
}

export async function generateEmojiImage({
  productName,
  description,
  branded,
  personal,
  locale,
  referenceJpeg,
  provider: providerInput = process.env.AI_PROVIDER,
  clients,
}: GenerateEmojiImageOptions) {
  if (productName.trim().length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH) {
    throw new AiInputTooLargeError('Emoji generation productName exceeds maximum length');
  }
  if (description && description.trim().length > AI_INPUT_LIMITS.MAX_EMOJI_DESCRIPTION_LENGTH) {
    throw new AiInputTooLargeError('Emoji generation description exceeds maximum length');
  }
  const provider = personal ? 'gemini' : getProvider(providerInput);

  // FR-9: a missing key is reported by the adapter, before any SDK client is created.
  if (provider === 'gpt-image') {
    const apiKey = process.env.OPENAI_API_KEY ?? '';
    const generated = await generateWithOpenAI({ productName, description, apiKey }, clients);
    return {
      ...generated,
      provider,
      cacheKey: getEmojiGenerationCacheKey(productName, description, generated.promptVersion),
    };
  }

  const apiKey = process.env.GOOGLE_GENAI_API_KEY ?? '';
  const generated = await generateWithGoogleImage(
    { productName, description, branded, personal, locale, referenceJpeg, apiKey },
    clients
  );
  return {
    ...generated,
    provider,
    cacheKey: getEmojiGenerationCacheKey(productName, description, generated.promptVersion),
  };
}

// Stores a picture that is already normalized (a WebP from normalizeEmojiImage).
export async function uploadNormalizedEmojiImage({
  imageBuffer,
  productName,
  utapi = new UTApi(),
}: Omit<UploadEmojiImageOptions, 'beforeUpload'>) {
  const fileName = emojiFileName(productName);
  const file = new File([new Uint8Array(imageBuffer)], fileName, { type: NORMALIZED_EMOJI_MIME });
  const uploadResult = await utapi.uploadFiles(file);

  if (!uploadResult || uploadResult.error) {
    throw new OperatorError('Failed to upload image to storage');
  }

  const imageUrl = uploadResult.data?.url;
  if (!imageUrl) {
    throw new OperatorError('Upload succeeded but no URL returned');
  }

  return {
    imageUrl,
    fileName,
  };
}

export async function uploadEmojiImage({
  imageBuffer,
  productName,
  utapi,
  beforeUpload,
}: UploadEmojiImageOptions) {
  // Every stored emoji is normalized: no white field, the same margins, a fixed 256 WebP.
  const normalized = await normalizeEmojiImage(imageBuffer);
  if (beforeUpload) await beforeUpload();
  return uploadNormalizedEmojiImage({ imageBuffer: normalized, productName, utapi });
}

export function base64ToImageBuffer(base64: string) {
  const base64Data = base64.replace(/^data:image\/\w+;base64,/, '');
  return Buffer.from(base64Data, 'base64');
}

export async function uploadEmojiBase64Image({
  base64,
  productName,
}: {
  base64: string;
  productName?: string;
}) {
  return uploadEmojiImage({
    imageBuffer: base64ToImageBuffer(base64),
    productName,
  });
}

export async function generateAndUploadEmojiAsset({
  productName,
  description,
  branded,
  referenceJpeg,
  provider,
  clients,
}: GenerateEmojiImageOptions) {
  const generated = await generateEmojiImage({
    productName,
    description,
    branded,
    referenceJpeg,
    provider,
    clients,
  });
  const uploaded = await uploadEmojiImage({
    imageBuffer: generated.imageBuffer,
    productName,
  });

  return {
    ...uploaded,
    provider: generated.provider,
    model: generated.model,
    promptVersion: generated.promptVersion,
    cacheKey: generated.cacheKey,
  };
}
