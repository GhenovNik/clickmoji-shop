import type { Locale } from '@/i18n/config';
import { AI_INPUT_LIMITS, AiInputTooLargeError } from '@/lib/ai-input-validation';
import {
  generateWithGoogleImage,
  generateWithOpenAI,
  type EmojiImageClientFactory,
  type GoogleImageClient,
} from '@/lib/services/emoji-image-adapters';
import { normalizeEmojiImage } from '@/lib/services/emoji-image-normalize';
import { uploadNormalizedEmojiImage, type NormalizedUpload } from '@/lib/services/emoji-upload';
import { getEmojiGenerationCacheKey } from '@/lib/prompts/emoji-generation';
import type { EmojiProvider } from '@/lib/services/emoji-errors';

export type { EmojiProvider };
export { uploadNormalizedEmojiImage };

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
  googleClient?: GoogleImageClient;
};

type UploadEmojiImageOptions = NormalizedUpload & {
  /** Asked after the picture is normalized, right before the upload; refuses by throwing. */
  beforeUpload?: () => Promise<void>;
};

function getProvider(value?: string): EmojiProvider {
  return value === 'gpt-image' ? 'gpt-image' : 'gemini';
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
  googleClient,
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

  const generated = await generateWithGoogleImage(
    {
      productName,
      description,
      branded,
      personal,
      locale,
      referenceJpeg,
      ...(googleClient && { googleClient }),
    },
    clients
  );
  return {
    ...generated,
    provider,
    cacheKey: getEmojiGenerationCacheKey(productName, description, generated.promptVersion),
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
  googleClient,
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
