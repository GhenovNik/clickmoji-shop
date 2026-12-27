// What the browser and the server both know about an own photo (AGE-2111). The browser checks for a
// quick answer; the server repeats every check and trusts none of them.

/** The file a person may choose. */
export const PHOTO_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** The body the server reads. The browser sends a reduced picture, far below this. */
export const PHOTO_BODY_MAX_BYTES = 1024 * 1024;
/** The longest side of a stored photo. */
export const PHOTO_SIDE = 512;

export const PHOTO_ISSUES = [
  'PHOTO_TYPE',
  'PHOTO_ANIMATED',
  'PHOTO_FILE_TOO_LARGE',
  'PHOTO_TOO_LARGE',
  'PHOTO_DIMENSIONS',
  'PHOTO_UNREADABLE',
] as const;
export type PhotoIssue = (typeof PHOTO_ISSUES)[number];
/** The HTTP status with which the server refuses such a photo. */
export const PHOTO_ISSUE_STATUS = {
  PHOTO_TYPE: 415,
  PHOTO_ANIMATED: 415,
  PHOTO_FILE_TOO_LARGE: 413,
  PHOTO_TOO_LARGE: 413,
  PHOTO_DIMENSIONS: 422,
  PHOTO_UNREADABLE: 422,
} as const satisfies Record<PhotoIssue, number>;
export type PhotoFormat = 'jpeg' | 'png' | 'webp';

const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

/** The type by the content; the name and the declared type of a file say nothing. */
export function photoFormat(bytes: Uint8Array): PhotoFormat | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (ascii(bytes, 0, 8) === PNG_SIGNATURE) return 'png';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * Whether a PNG or a WebP is an animation. It is read from the file itself, because decoders show
 * only the first frame of an animated PNG and do not say that there are more.
 */
export function isAnimatedPhoto(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const format = photoFormat(bytes);
  if (format === 'webp') {
    // The flag of an animation in the header of the extended format.
    return bytes.length > 20 && ascii(bytes, 12, 16) === 'VP8X' && (bytes[20] & 0x02) !== 0;
  }
  if (format !== 'png') return false;
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const type = ascii(bytes, offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IEND') return false;
    // Length, type, data, checksum.
    offset += 12 + view.getUint32(offset);
  }
  return false;
}
