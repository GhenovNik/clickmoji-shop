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

// tRNS contains either a single transparent sample (gray/RGB, 16-bit fields)
// or an alpha table for a prefix of the palette. Explicit alpha forbids tRNS.
function validTransparency(data: Buffer, color: number, depth: number, paletteEntries: number) {
  if (color === 3) return data.length > 0 && data.length <= paletteEntries;
  if (color !== 0 && color !== 2) return false;
  if (data.length !== (color === 0 ? 2 : 6)) return false;
  for (let i = 0; i < data.length; i += 2) {
    if (data.readUInt16BE(i) >= 2 ** depth) return false;
  }
  return true;
}

// Sharp can finish decoding the pixels without reading IEND. Before retaining the
// original PNG (including in batch history), check the entire chunk stream too.
function intactPng(bytes: Buffer) {
  let offset = PNG_SIGNATURE.length;
  let depth = 0;
  let color = 0;
  let paletteEntries = 0;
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
    } else if (type === 'PLTE') {
      if (paletteEntries || transparency || dataStarted || color === 0 || color === 4) return false;
      if (!length || length > 768 || length % 3 !== 0) return false;
      paletteEntries = length / 3;
      if (color === 3 && paletteEntries > 2 ** depth) return false;
    } else if (type === 'tRNS') {
      if (transparency || dataStarted) return false;
      const data = bytes.subarray(offset + 8, checksum);
      if (!validTransparency(data, color, depth, paletteEntries)) return false;
      transparency = true;
    } else if (type === 'IDAT') {
      if (dataEnded || (color === 3 && !paletteEntries)) return false;
      dataStarted = true;
    } else if (type === 'IEND') {
      return dataStarted && length === 0 && checksum + 4 === bytes.length;
    } else {
      // Ancillary chunks may follow IDAT; another critical chunk (including IHDR) may not.
      if (type[0] === type[0].toUpperCase()) return false;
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
    'Emoji image generation invalid-png: corrupt PNG data'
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
