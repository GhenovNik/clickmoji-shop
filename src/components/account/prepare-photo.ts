import { PHOTO_SIDE, type PhotoIssue } from '@/lib/avatar-photo-format';
import { canvasJpeg, withDecodedPhoto } from '@/lib/decode-photo';

/**
 * Makes the picture that is shown and sent from a chosen file: the centred square, reduced. Drawing
 * applies the orientation, and nothing but the pixels leaves the device, so the location does not.
 */
export function preparePhoto(file: File): Promise<{ blob: Blob } | { issue: PhotoIssue }> {
  return withDecodedPhoto<{ blob: Blob }>(file, async (image) => {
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
    const blob = await canvasJpeg(canvas, 0.92);
    return blob ? { blob } : { issue: 'PHOTO_UNREADABLE' };
  });
}
