import { crc32 } from 'node:zlib';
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

// Sharp can finish decoding the pixels without reading IEND. Before retaining the
// original PNG (including in batch history), check the entire chunk stream too.
// Only RGB (color type 2) and RGBA (6) pass: the feature needs no other kind, and palette or
// grayscale files would need checks of their own that sharp does not make.
function intactPng(bytes: Buffer) {
  let offset = PNG_SIGNATURE.length;
  let depth = 0;
  let color = 0;
  let transparency = false;
  let dataStarted = false;
  let dataEnded = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const checksum = offset + 8 + length;
    if (checksum + 4 > bytes.length) return false;
    if (crc32(bytes.subarray(offset + 4, checksum)) !== bytes.readUInt32BE(checksum)) return false;

    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) return false;
    if (offset === PNG_SIGNATURE.length) {
      if (type !== 'IHDR' || length !== 13) return false;
      depth = bytes[offset + 16];
      color = bytes[offset + 17];
      if (color !== 2 && color !== 6) return false;
    } else if (type === 'tRNS') {
      // One transparent RGB sample in 16-bit fields. RGBA has its own alpha and forbids tRNS.
      if (color !== 2 || length !== 6 || transparency || dataStarted) return false;
      for (let i = offset + 8; i < checksum; i += 2) {
        if (bytes.readUInt16BE(i) >= 2 ** depth) return false;
      }
      transparency = true;
    } else if (type === 'IDAT') {
      if (dataEnded) return false;
      dataStarted = true;
    } else if (type === 'IEND') {
      return dataStarted && length === 0 && checksum + 4 === bytes.length;
    } else {
      // The content of other ancillary chunks is not checked beyond framing and CRC, nor is PLTE,
      // a mere suggestion in RGB and RGBA files. Later processing may still use their metadata:
      // the normalizer applies eXIf orientation. Any other critical chunk (including a second
      // IHDR) is refused.
      if (type !== 'PLTE' && type[0] === type[0].toUpperCase()) return false;
      if (dataStarted) dataEnded = true;
    }
    offset = checksum + 4;
  }
  return false;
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
    'Emoji image generation invalid-png: expected an intact RGB or RGBA PNG'
  );
  if (detectedFormat === 'unknown' && mimeType === 'image/png') throw invalidPng;
  if (detectedFormat === 'unknown' || detectedFormat === 'gif') throw unsupported;
  if (detectedFormat === 'png' && !intactPng(bytes)) throw invalidPng;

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
