import sharp from 'sharp';
import { MAX_PERSONAL_EMOJI_BYTES } from '@/lib/image-ai-account';
import { EmojiImageGenerationError } from '@/lib/services/emoji-errors';
import {
  EmojiImageTooLargeError,
  EmptyEmojiImageError,
  normalizeEmojiImage,
} from '@/lib/services/emoji-image-normalize';

const DRAFT_SIDE = 512;

/**
 * The picture of Google as it is stored: 512 × 512 WebP. One that is too detailed for the table is
 * written once more with less quality, because it is already paid for.
 */
export async function personalDraftImage(picture: Buffer): Promise<Uint8Array<ArrayBuffer>> {
  try {
    let bytes = await normalizeEmojiImage(picture, { size: DRAFT_SIDE });
    if (bytes.length > MAX_PERSONAL_EMOJI_BYTES) {
      bytes = await sharp(bytes).webp({ quality: 45, alphaQuality: 60 }).toBuffer();
    }
    return new Uint8Array(bytes);
  } catch (error) {
    // The message of the decoder describes the picture; only the class goes on.
    const kind =
      error instanceof EmptyEmojiImageError
        ? 'empty-image'
        : error instanceof EmojiImageTooLargeError
          ? 'too-large'
          : 'invalid-png';
    throw new EmojiImageGenerationError(kind, 'The picture cannot be stored');
  }
}
