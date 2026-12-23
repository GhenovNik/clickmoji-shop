import sharp from 'sharp';
import { EmojiImageGenerationError } from './emoji-errors';
import { MAX_INPUT_PIXELS } from './emoji-image-normalize';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const LOGGABLE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/svg+xml',
  'image/bmp',
  'image/tiff',
  'application/octet-stream',
]);

// @google/genai 3.9 rejects imageConfig.outputMimeType on the Developer API. Its
// httpOptions.extraBody merges the v1beta REST responseFormat into generationConfig.
export function googlePngOptions(imageSize?: 'IMAGE_SIZE_ONE_K') {
  const image = { mimeType: 'IMAGE_PNG', aspectRatio: 'ASPECT_RATIO_ONE_BY_ONE', imageSize };
  return { extraBody: { generationConfig: { responseFormat: { image } } } };
}

// Restrict the decoders we invoke, even for a provider response labelled image/png.
function detectFormat(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return 'webp';
  }
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'gif';
  return 'unknown';
}

function tooLarge() {
  return new EmojiImageGenerationError(
    'too-large',
    `Emoji image generation too-large: limit ${MAX_IMAGE_BYTES} bytes and ${MAX_INPUT_PIXELS} pixels`
  );
}

export async function decodeGeneratedImage(data?: string, mimeType?: string) {
  const encoded = typeof data === 'string' ? data : '';
  // Only decode the header for diagnostics if the payload already exceeds the byte budget.
  const oversized = encoded.length > MAX_BASE64_LENGTH;
  const bytes = Buffer.from(oversized ? encoded.slice(0, 16) : encoded, 'base64');
  const detectedFormat = detectFormat(bytes);
  console.info('Emoji image format:', {
    mimeType: mimeType == null ? 'missing' : LOGGABLE_MIME_TYPES.has(mimeType) ? mimeType : 'other',
    detectedFormat,
  });
  if (oversized || bytes.length > MAX_IMAGE_BYTES) throw tooLarge();
  if (!bytes.length) {
    throw new EmojiImageGenerationError('empty-image', 'Emoji image generation empty-image');
  }
  const unsupported = new EmojiImageGenerationError(
    'unsupported-format',
    'Emoji image generation unsupported-format: expected a decodable PNG, JPEG or WebP'
  );
  const invalidPng = new EmojiImageGenerationError(
    'invalid-png',
    'Emoji image generation invalid-png: corrupt PNG data'
  );
  if (detectedFormat === 'unknown' && mimeType === 'image/png') throw invalidPng;
  if (detectedFormat === 'unknown' || detectedFormat === 'gif') throw unsupported;

  let png: Buffer;
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' });
    if (detectedFormat === 'png') {
      // A header alone does not establish decodability. Preserve the original PNG and alpha.
      await image.raw().toBuffer();
      png = bytes;
    } else {
      png = await image.rotate().png().toBuffer();
    }
  } catch (error) {
    if (error instanceof Error && /pixel limit/i.test(error.message)) throw tooLarge();
    throw detectedFormat === 'png' ? invalidPng : unsupported;
  }
  if (png.length > MAX_IMAGE_BYTES) throw tooLarge();
  return { png, detectedFormat };
}
