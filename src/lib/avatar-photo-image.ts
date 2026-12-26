import sharp, { type ResizeOptions } from 'sharp';
import {
  PHOTO_BODY_MAX_BYTES,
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

type Pixels = { data: Buffer; raw: { width: number; height: number; channels: 1 | 2 | 3 | 4 } };

/**
 * The upright pixels of a photo that a stranger sent, resized as asked, given to `encode`; or why it is
 * not usable. Making a picture from pixels alone drops everything else, the location too.
 */
async function fromPhoto<T>(
  input: Buffer,
  resize: (width: number, height: number) => ResizeOptions,
  encode: (pixels: Pixels) => Promise<T | { issue: PhotoIssue }>
): Promise<T | { issue: PhotoIssue }> {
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

    const { data, info } = await sharp(input, {
      limitInputPixels: PHOTO_MAX_PIXELS,
      // A file that ends too early is refused, not completed with grey.
      failOn: 'warning',
    })
      .timeout({ seconds: 10 })
      .autoOrient()
      .resize(resize(width, height))
      .raw()
      .toBuffer({ resolveWithObject: true });
    return await encode({
      data,
      raw: { width: info.width, height: info.height, channels: info.channels },
    });
  } catch {
    // The message of the decoder describes the file; it is neither shown nor logged.
    return { issue: 'PHOTO_UNREADABLE' };
  }
}

/** The own photo: a centred square of at most 512 × 512, WebP of at most 150 KB. */
export function normalizePhoto(
  input: Buffer
): Promise<{ bytes: Uint8Array<ArrayBuffer> } | { issue: PhotoIssue }> {
  return fromPhoto(
    input,
    (width, height) => {
      const side = Math.min(PHOTO_SIDE, width, height);
      return { width: side, height: side, fit: 'cover', position: 'centre' };
    },
    async ({ data, raw }) => {
      for (const attempt of ATTEMPTS) {
        const size = Math.min(raw.width, attempt.side);
        const bytes = await sharp(data, { raw })
          .resize(size, size)
          .webp({ quality: attempt.quality })
          .toBuffer();
        if (bytes.length <= PHOTO_STORED_MAX_BYTES) return { bytes: new Uint8Array(bytes) };
      }
      return { issue: 'PHOTO_TOO_LARGE' };
    }
  );
}

/** The longest side for which the input of a photo is reserved (`REFERENCE_TOKEN_BOUND`). */
const MODEL_PHOTO_SIDE = 1024;

/** The photo that a picture is drawn from (AGE-2098): the whole of it, as a new JPEG of at most 1 MB. */
export function photoForModel(input: Buffer): Promise<{ jpeg: Buffer } | { issue: PhotoIssue }> {
  return fromPhoto(
    input,
    () => ({
      width: MODEL_PHOTO_SIDE,
      height: MODEL_PHOTO_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    }),
    async ({ data, raw }) => {
      for (const quality of [88, 70, 50]) {
        const jpeg = await sharp(data, { raw })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality })
          .toBuffer();
        if (jpeg.length <= PHOTO_BODY_MAX_BYTES) return { jpeg };
      }
      return { issue: 'PHOTO_TOO_LARGE' };
    }
  );
}
