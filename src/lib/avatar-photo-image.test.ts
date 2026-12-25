// @vitest-environment node
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { isAnimatedPhoto, photoFormat } from './avatar-photo-format';
import { PHOTO_MAX_PIXELS, PHOTO_STORED_MAX_BYTES, normalizePhoto } from './avatar-photo-image';
import {
  animatedPng,
  animatedWebp,
  photoFile,
  photoWithLocation,
  rotatedPhoto,
  svgFile,
} from '@/test/photo-files';

const stored = async (input: Buffer) => {
  const result = await normalizePhoto(input);
  if ('issue' in result) throw new Error(result.issue);
  return Buffer.from(result.bytes);
};
const colourAt = async (bytes: Buffer, left: number, top: number) => {
  const { data } = await sharp(bytes)
    .removeAlpha()
    .extract({ left, top, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return ['red', 'green', 'blue'][[...data].indexOf(Math.max(...data))];
};
const noise = (side: number, channels: 3 | 4) => {
  let seed = 7;
  const data = Buffer.alloc(side * side * channels);
  for (let index = 0; index < data.length; index += 1) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    data[index] = seed >>> 16;
  }
  return sharp(data, { raw: { width: side, height: side, channels } })
    .png()
    .toBuffer();
};

describe('a photo that is stored', () => {
  it.each(['jpeg', 'png', 'webp'] as const)('is a square WebP made from %s', async (format) => {
    const result = await stored(await photoFile({ width: 900, height: 600, format }));
    expect(result.length).toBeLessThanOrEqual(PHOTO_STORED_MAX_BYTES);
    expect(await sharp(result).metadata()).toMatchObject({
      format: 'webp',
      width: 512,
      height: 512,
    });
  });

  it('is not enlarged', async () => {
    const result = await stored(await photoFile({ width: 90, height: 60 }));
    expect(await sharp(result).metadata()).toMatchObject({ width: 60, height: 60 });
  });

  it('has no location and no other metadata', async () => {
    const input = await photoWithLocation();
    // The file really has what must disappear.
    expect((await sharp(input).metadata()).exif?.includes('Fixture camera')).toBe(true);
    expect(input.includes('Fixture camera')).toBe(true);

    const result = await stored(input);
    const { exif, xmp, iptc, icc, orientation } = await sharp(result).metadata();
    expect([exif, xmp, iptc, icc, orientation]).toEqual(Array(5).fill(undefined));
    expect(result.includes('Fixture camera')).toBe(false);
    expect(result.includes('EXIF')).toBe(false);
  });

  it('stands upright when the camera was turned', async () => {
    const input = await rotatedPhoto();
    // As stored by the camera the red half is on the left; the mark in the file turns it up.
    expect(await colourAt(input, 20, 100)).toBe('red');
    const result = await stored(input);
    expect(await colourAt(result, 100, 20)).toBe('red');
    expect(await colourAt(result, 100, 180)).toBe('blue');
  });

  it.each([3, 4] as const)('fits into 150 KB also as noise of %i channels', async (channels) => {
    const input = await noise(600, channels);
    // Without a second attempt it would not fit, or the case proves nothing.
    const first = await sharp(input).resize(512, 512).webp({ quality: 82 }).toBuffer();
    expect(first.length).toBeGreaterThan(PHOTO_STORED_MAX_BYTES);
    expect((await stored(input)).length).toBeLessThanOrEqual(PHOTO_STORED_MAX_BYTES);
  });
});

describe('a file that is refused', () => {
  it.each([
    ['text renamed to .jpg', () => Buffer.from('not a photo, just a text'), 'PHOTO_TYPE'],
    ['an empty file', () => Buffer.alloc(0), 'PHOTO_TYPE'],
    ['SVG', svgFile, 'PHOTO_TYPE'],
    ['GIF', () => photoFile({ width: 20, height: 20, format: 'gif' }), 'PHOTO_TYPE'],
    ['TIFF', () => photoFile({ width: 20, height: 20, format: 'tiff' }), 'PHOTO_TYPE'],
    ['an animated WebP', animatedWebp, 'PHOTO_ANIMATED'],
    ['an animated PNG', animatedPng, 'PHOTO_ANIMATED'],
    [
      'a JPEG signature with text',
      () => Buffer.from('\xff\xd8\xff text', 'latin1'),
      'PHOTO_UNREADABLE',
    ],
  ])('is %s', async (_title, file, issue) => {
    expect(await normalizePhoto(await file())).toEqual({ issue });
  });

  it.each(['jpeg', 'png', 'webp'] as const)('is a truncated %s', async (format) => {
    const file = await photoFile({ width: 400, height: 400, format, detailed: true });
    for (const share of [0.5, 0.9])
      expect(await normalizePhoto(file.subarray(0, file.length * share))).toEqual({
        issue: 'PHOTO_UNREADABLE',
      });
  });

  it('has more pixels than the limit, and one exactly at the limit is stored', async () => {
    const side = Math.sqrt(PHOTO_MAX_PIXELS);
    const at = await photoFile({ width: side, height: side, format: 'png' });
    const above = await photoFile({ width: side + 1, height: side, format: 'png' });
    // Both are small files: the size in bytes says nothing about the picture.
    expect(above.length).toBeLessThan(300_000);
    expect(await normalizePhoto(at)).toHaveProperty('bytes');
    expect(await normalizePhoto(above)).toEqual({ issue: 'PHOTO_DIMENSIONS' });
  }, 20_000);

  it('claims a gigantic size in its header', async () => {
    const file = await photoFile({ width: 8, height: 8, format: 'png' });
    file.writeUInt32BE(60_000, 16);
    file.writeUInt32BE(60_000, 20);
    file.writeUInt32BE(crc32(file.subarray(12, 29)), 29);
    expect(await normalizePhoto(file)).toEqual({ issue: 'PHOTO_DIMENSIONS' });
  });
});

describe('the format of a file', () => {
  it('tells an animation from a still picture', async () => {
    for (const format of ['jpeg', 'png', 'webp'] as const) {
      const file = await photoFile({ width: 30, height: 30, format });
      expect(photoFormat(file)).toBe(format);
      expect(isAnimatedPhoto(file)).toBe(false);
    }
    expect(isAnimatedPhoto(await animatedPng())).toBe(true);
    expect(isAnimatedPhoto(await animatedWebp())).toBe(true);
  });

  it('ends on a PNG with a broken chain of chunks', () => {
    const signature = Buffer.from('89504e470d0a1a0a', 'hex');
    expect(isAnimatedPhoto(Buffer.concat([signature, Buffer.alloc(8, 0xff)]))).toBe(false);
    expect(isAnimatedPhoto(Buffer.concat([signature, Buffer.alloc(3)]))).toBe(false);
  });
});
