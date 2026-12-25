import sharp from 'sharp';
import {
  PHOTO_SIDE,
  isAnimatedPhoto,
  photoFormat,
  type PhotoIssue,
} from '@/lib/avatar-photo-format';

/** The table refuses more (`user_avatar_photos_bytes_check`). */
export const PHOTO_STORED_MAX_BYTES = 150 * 1024;
/** A small file can unpack into a huge picture, so the size in its header is checked first. */
export const PHOTO_MAX_PIXELS = 4096 * 4096;

// The first one that fits is stored. A photo fits at once; noise and a detailed transparency do not.
const ATTEMPTS = [512, 384, 256, 128].flatMap((side) =>
  [82, 65, 45].map((quality) => ({ side, quality }))
);

/**
 * A new picture made from the bytes of a stranger: upright, a centred square of at most 512 × 512,
 * WebP of at most 150 KB. Encoding it again drops everything that is not a pixel, the location too.
 */
export async function normalizePhoto(
  input: Buffer
): Promise<{ bytes: Uint8Array<ArrayBuffer> } | { issue: PhotoIssue }> {
  // Before sharp sees the bytes: it would also open SVG and other formats.
  if (!photoFormat(input)) return { issue: 'PHOTO_TYPE' };
  if (isAnimatedPhoto(input)) return { issue: 'PHOTO_ANIMATED' };

  try {
    // Reads the header only, so the limit of sharp is not needed and would hide the reason.
    const {
      width,
      height,
      pages = 1,
    } = await sharp(input, {
      limitInputPixels: false,
    }).metadata();
    if (pages > 1) return { issue: 'PHOTO_ANIMATED' };
    if (width * height > PHOTO_MAX_PIXELS) return { issue: 'PHOTO_DIMENSIONS' };

    const side = Math.min(PHOTO_SIDE, width, height);
    const { data, info } = await sharp(input, {
      limitInputPixels: PHOTO_MAX_PIXELS,
      // A file that ends too early is refused, not completed with grey.
      failOn: 'warning',
    })
      .timeout({ seconds: 10 })
      .autoOrient()
      .resize(side, side, { fit: 'cover', position: 'centre' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = { width: info.width, height: info.height, channels: info.channels };

    for (const attempt of ATTEMPTS) {
      const size = Math.min(side, attempt.side);
      const bytes = await sharp(data, { raw })
        .resize(size, size)
        .webp({ quality: attempt.quality })
        .toBuffer();
      if (bytes.length <= PHOTO_STORED_MAX_BYTES) return { bytes: new Uint8Array(bytes) };
    }
    return { issue: 'PHOTO_TOO_LARGE' };
  } catch {
    // The message of the decoder describes the file; it is neither shown nor logged.
    return { issue: 'PHOTO_UNREADABLE' };
  }
}
