import type { PhotoIssue } from '@/lib/avatar-photo-format';
import { canvasJpeg, withDecodedPhoto } from '@/lib/decode-photo';

/** The longest side of a photo that a picture is drawn from (AGE-2098, FR-11). */
export const MODEL_PHOTO_SIDE = 1024;
/** The body of a press is at most 1 MB with its fields; the photo leaves them room. */
export const MODEL_PHOTO_MAX_BYTES = 900_000;

/**
 * The whole photo, not cropped, at most 1024 px on its longer side, upright, as a JPEG that fits into
 * one press. A small photo is not enlarged. Noise that stays too large at the lowest quality is refused.
 */
export function reduceModelPhoto(file: File): Promise<{ blob: Blob } | { issue: PhotoIssue }> {
  return withDecodedPhoto<{ blob: Blob }>(file, async (image) => {
    const { naturalWidth, naturalHeight } = image;
    const scale = Math.min(1, MODEL_PHOTO_SIDE / Math.max(naturalWidth, naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return { issue: 'PHOTO_UNREADABLE' };
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.75, 0.55]) {
      const blob = await canvasJpeg(canvas, quality);
      if (!blob) return { issue: 'PHOTO_UNREADABLE' };
      if (blob.size <= MODEL_PHOTO_MAX_BYTES) return { blob };
    }
    return { issue: 'PHOTO_TOO_LARGE' };
  });
}
