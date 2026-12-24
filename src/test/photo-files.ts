import { crc32 } from 'node:zlib';
import sharp from 'sharp';

// Synthetic photos for the tests of the own photo (AGE-2111). Real files, drawn here: no picture of a
// person and no file from a camera is in the repository.

interface PhotoFileOptions {
  width: number;
  height: number;
  format?: 'jpeg' | 'png' | 'webp' | 'gif' | 'tiff';
  /** The colour of the picture; it tells one photo from another. */
  colour?: string;
  /** Stripes instead of one colour, so that the end of the file matters. */
  detailed?: boolean;
}

export async function photoFile({
  width,
  height,
  format = 'jpeg',
  colour = '#c03030',
  detailed = false,
}: PhotoFileOptions): Promise<Buffer> {
  const picture = sharp({ create: { width, height, channels: 3, background: colour } });
  if (detailed) {
    const stripes = Array.from(
      { length: Math.ceil(height / 6) },
      (_, index) =>
        `<rect y="${index * 6}" width="${(index * 37) % width}" height="3" fill="hsl(${index * 23} 80% 50%)"/>`
    ).join('');
    picture.composite([
      { input: Buffer.from(`<svg width="${width}" height="${height}">${stripes}</svg>`) },
    ]);
  }
  return picture.toFormat(format).toBuffer();
}

/** A drawn person, for the screenshots: 900 × 600, so the sides are cut off. */
export const portraitFile = () =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600">
      <rect width="900" height="600" fill="#9cc7d8"/><rect y="430" width="900" height="170" fill="#7fae8b"/>
      <circle cx="750" cy="110" r="60" fill="#ffe08a"/>
      <path d="M270 600c0-130 80-190 180-190s180 60 180 190z" fill="#d9694f"/>
      <rect x="410" y="350" width="80" height="90" rx="36" fill="#e3ab86"/>
      <circle cx="450" cy="260" r="125" fill="#f0bd98"/>
      <path d="M322 262c-10-120 60-170 132-170s140 54 126 172c-26-70-60-92-126-92s-106 26-132 90z" fill="#4c3527"/>
      <circle cx="405" cy="265" r="11" fill="#33241b"/><circle cx="497" cy="265" r="11" fill="#33241b"/>
      <path d="M405 312q46 42 92 0" fill="none" stroke="#9c4a3a" stroke-width="10" stroke-linecap="round"/>
    </svg>`)
  )
    .jpeg({ quality: 92 })
    .toBuffer();

/** A JPEG with a position on the map and the name of a camera. */
export async function photoWithLocation(): Promise<Buffer> {
  return sharp(await photoFile({ width: 640, height: 480 }))
    .withExif({
      IFD0: { Make: 'Fixture camera', Copyright: 'Fixture camera owner' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '51/1 30/1 3230/100',
        GPSLongitudeRef: 'W',
        GPSLongitude: '0/1 7/1 4366/100',
      },
    })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">Fixture camera</x:xmpmeta>')
    .jpeg()
    .toBuffer();
}

/** 200 × 200, red left and blue right, with the mark «turn by 90°»: upright, red is at the top. */
export async function rotatedPhoto(): Promise<Buffer> {
  const blue = await photoFile({ width: 100, height: 200, format: 'png', colour: '#2030d0' });
  return sharp(await photoFile({ width: 200, height: 200, format: 'png', colour: '#d02020' }))
    .composite([{ input: blue, left: 100, top: 0 }])
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 95 })
    .toBuffer();
}

export const svgFile = () =>
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>'
  );

export async function animatedWebp(): Promise<Buffer> {
  const frames = await Promise.all(
    ['#c03030', '#3030c0'].map((colour) =>
      photoFile({ width: 40, height: 40, format: 'png', colour })
    )
  );
  return sharp(frames, { join: { animated: true } })
    .webp({ delay: [100, 100] })
    .toBuffer();
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const result = Buffer.alloc(body.length + 8);
  result.writeUInt32BE(data.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), body.length + 4);
  return result;
}

/** A PNG of two frames. sharp does not write one, so the chunks of the animation are added here. */
export async function animatedPng(): Promise<Buffer> {
  const png = await photoFile({ width: 40, height: 40, format: 'png' });
  const header = 8 + 25;
  const numbers = (...values: number[]) => {
    const data = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => data.writeUInt32BE(value, index * 4));
    return data;
  };
  const frame = (sequence: number) =>
    chunk(
      'fcTL',
      Buffer.concat([numbers(sequence, 40, 40, 0, 0), Buffer.from([0, 1, 0, 10, 0, 0])])
    );
  const start = png.indexOf('IDAT', 0, 'latin1') - 4;
  const picture = png.subarray(start + 8, start + 8 + png.readUInt32BE(start));
  return Buffer.concat([
    png.subarray(0, header),
    chunk('acTL', numbers(2, 0)),
    frame(0),
    chunk('IDAT', picture),
    frame(1),
    chunk('fdAT', Buffer.concat([numbers(2), picture])),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
