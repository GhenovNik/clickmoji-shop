import {
  PHOTO_FILE_MAX_BYTES,
  PHOTO_SIDE,
  isAnimatedPhoto,
  photoFormat,
  type PhotoIssue,
} from '@/lib/avatar-photo-format';

/**
 * Makes the picture that is shown and sent from a chosen file: the centred square, reduced. Drawing
 * applies the orientation, and nothing but the pixels leaves the device, so the location does not.
 */
export async function preparePhoto(file: File): Promise<{ blob: Blob } | { issue: PhotoIssue }> {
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
    const crop = Math.min(image.naturalWidth, image.naturalHeight);
    const side = Math.min(crop, PHOTO_SIDE);
    const canvas = document.createElement('canvas');
    canvas.width = side;
    canvas.height = side;
    const context = canvas.getContext('2d');
    if (!context) return { issue: 'PHOTO_UNREADABLE' };
    // JPEG has no transparency; without this it would be black. The colour is that of the circle.
    context.fillStyle = '#fefaf4';
    context.fillRect(0, 0, side, side);
    context.imageSmoothingQuality = 'high';
    const left = (image.naturalWidth - crop) / 2;
    const top = (image.naturalHeight - crop) / 2;
    context.drawImage(image, left, top, crop, crop, 0, 0, side, side);
    // Not every Safari can write WebP; the server stores WebP in any case.
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.92)
    );
    return blob ? { blob } : { issue: 'PHOTO_UNREADABLE' };
  } catch {
    // The file is gone, damaged, or too large for the memory of the device.
    return { issue: 'PHOTO_UNREADABLE' };
  } finally {
    if (source) URL.revokeObjectURL(source);
  }
}
