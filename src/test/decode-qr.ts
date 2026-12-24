import jsQR from 'jsqr';
import sharp from 'sharp';

/** Reads the QR code of a picture (SVG source or PNG), as the camera of another phone would. */
export async function decodeQr(picture: string | Buffer): Promise<string | null> {
  const input = typeof picture === 'string' ? Buffer.from(picture, 'utf8') : picture;
  const { data, info } = await sharp(input)
    .flatten({ background: '#ffffff' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return jsQR(Uint8ClampedArray.from(data), info.width, info.height)?.data ?? null;
}
