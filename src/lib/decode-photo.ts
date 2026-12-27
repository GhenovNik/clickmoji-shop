import {
  PHOTO_FILE_MAX_BYTES,
  isAnimatedPhoto,
  photoFormat,
  type PhotoIssue,
} from '@/lib/avatar-photo-format';

/**
 * Reads a chosen photo in the browser: the checks that answer quickly, then the decoded picture for
 * `draw`. The server repeats every check. Drawing a decoded picture applies its orientation, and
 * only pixels are drawn, so the location does not leave the device.
 */
export async function withDecodedPhoto<T>(
  file: File,
  draw: (image: HTMLImageElement) => Promise<T | { issue: PhotoIssue }>
): Promise<T | { issue: PhotoIssue }> {
  if (file.size > PHOTO_FILE_MAX_BYTES) return { issue: 'PHOTO_FILE_TOO_LARGE' };
  let source: string | undefined;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const format = photoFormat(bytes);
    if (!format) return { issue: 'PHOTO_TYPE' };
    if (isAnimatedPhoto(bytes)) return { issue: 'PHOTO_ANIMATED' };

    // The type by the content: the browser would refuse a photo under a wrong name.
    source = URL.createObjectURL(new Blob([bytes], { type: `image/${format}` }));
    const image = new Image();
    image.src = source;
    await image.decode();
    return await draw(image);
  } catch {
    // The file is gone, damaged, or too large for the memory of the device.
    return { issue: 'PHOTO_UNREADABLE' };
  } finally {
    if (source) URL.revokeObjectURL(source);
  }
}

/** JPEG of a canvas, or null. Not every Safari can write WebP. */
export const canvasJpeg = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
