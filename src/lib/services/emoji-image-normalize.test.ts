// @vitest-environment node
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import {
  EmojiImageTooLargeError,
  EmptyEmojiImageError,
  NORMALIZED_EMOJI_SIZE,
  normalizeEmojiImage,
} from './emoji-image-normalize';

function svg(width: number, height: number, body: string, background = '#ffffff') {
  const fill =
    background === 'none' ? '' : `<rect width="100%" height="100%" fill="${background}"/>`;
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${fill}${body}</svg>`
    )
  )
    .png()
    .toBuffer();
}

async function decode(webp: Buffer) {
  const { data, info } = await sharp(webp)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const alphaAt = (x: number, y: number) => data[(y * info.width + x) * 4 + 3];
  let left = info.width;
  let right = -1;
  let top = info.height;
  let bottom = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (alphaAt(x, y) <= 20) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { info, alphaAt, box: { left, right, top, bottom } };
}

describe('normalizeEmojiImage', { timeout: 30_000 }, () => {
  it('encodes with the production WebP quality and effort', async () => {
    const input = await svg(64, 64, '<circle cx="32" cy="32" r="20" fill="#e53935"/>');
    const webp = vi.spyOn(Object.getPrototypeOf(sharp()), 'webp');
    try {
      await normalizeEmojiImage(input);
      expect(webp).toHaveBeenCalledExactlyOnceWith({ quality: 82, effort: 6 });
    } finally {
      webp.mockRestore();
    }
  });

  it('AGE-2098 keeps a white label inside a pack, on which the name of a personal picture stands', async () => {
    // The very white of the field, and lettering in the colour of the pack around it.
    const input = await svg(
      1024,
      1024,
      `<rect x="262" y="82" width="500" height="860" rx="40" fill="#c62828"/>
       <rect x="312" y="382" width="400" height="260" fill="#ffffff"/>
       <rect x="362" y="482" width="300" height="60" fill="#c62828"/>`
    );
    for (const size of [NORMALIZED_EMOJI_SIZE, 512]) {
      const { data, info } = await sharp(await normalizeEmojiImage(input, { size }))
        .raw()
        .toBuffer({ resolveWithObject: true });
      const at = (x: number, y: number) => {
        const start = (Math.round(y * size) * info.width + Math.round(x * size)) * 4;
        return [...data.subarray(start, start + 4)];
      };
      const [red, green, blue, alpha] = at(0.5, 0.42);
      expect(Math.min(red, green, blue)).toBeGreaterThan(240);
      expect(alpha).toBe(255);
      const [, letterGreen, , letterAlpha] = at(0.5, 0.5);
      expect(letterGreen).toBeLessThan(90);
      expect(letterAlpha).toBe(255);
      expect(at(0.05, 0.5)[3]).toBe(0);
    }
  });

  it('crops an off-centre object on white and centres it in a transparent 256 WebP', async () => {
    const input = await svg(600, 400, '<circle cx="120" cy="300" r="60" fill="#e53935"/>');

    const output = await normalizeEmojiImage(input);
    const { info, alphaAt, box } = await decode(output);

    expect((await sharp(output).metadata()).format).toBe('webp');
    expect(info.width).toBe(NORMALIZED_EMOJI_SIZE);
    expect(info.height).toBe(NORMALIZED_EMOJI_SIZE);
    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(255, 255)).toBe(0);
    expect(alphaAt(128, 128)).toBe(255);
    // The object fills 86% of the square, with the same margin on every side.
    expect(box.right - box.left).toBeGreaterThan(205);
    expect(box.right - box.left).toBeLessThan(230);
    expect(Math.abs(box.left - (255 - box.right))).toBeLessThanOrEqual(2);
    expect(Math.abs(box.top - (255 - box.bottom))).toBeLessThanOrEqual(2);
  });

  it('gives a small and a large picture of the same object the same size', async () => {
    const small = await normalizeEmojiImage(
      await svg(200, 200, '<rect x="80" y="70" width="40" height="60" fill="#43a047"/>')
    );
    const large = await normalizeEmojiImage(
      await svg(1200, 1200, '<rect x="100" y="300" width="400" height="600" fill="#43a047"/>')
    );

    // The edge blur is fixed in source pixels, so a tiny source keeps a slightly softer edge.
    const a = (await decode(small)).box;
    const b = (await decode(large)).box;
    expect(Math.abs(a.bottom - a.top - (b.bottom - b.top))).toBeLessThanOrEqual(4);
    expect(Math.abs(a.right - a.left - (b.right - b.left))).toBeLessThanOrEqual(4);
  });

  it('keeps shaded light details inside the object, like coconut flesh', async () => {
    const input = await svg(
      300,
      300,
      '<circle cx="150" cy="150" r="90" fill="#6d4c41"/><circle cx="150" cy="150" r="30" fill="#ececec"/>'
    );

    const { alphaAt } = await decode(await normalizeEmojiImage(input));

    expect(alphaAt(128, 128)).toBe(255);
  });

  it('keeps a pure white surface framed by pale grey shading even when clearing gaps', async () => {
    const input = await svg(
      300,
      300,
      '<circle cx="150" cy="150" r="90" fill="#c8c8c8"/><circle cx="150" cy="150" r="70" fill="#ffffff"/>'
    );

    const { alphaAt } = await decode(await normalizeEmojiImage(input, { clearEnclosedGaps: true }));

    expect(alphaAt(128, 128)).toBe(255);
  });

  it('keeps a white label on coloured packaging by default', async () => {
    for (const label of ['#ffffff', '#fafafa']) {
      const input = await svg(
        256,
        256,
        `<rect x="64" y="64" width="128" height="128" fill="#2e7d32"/><rect x="96" y="96" width="64" height="64" fill="${label}"/>`
      );

      const { alphaAt } = await decode(await normalizeEmojiImage(input));

      expect(alphaAt(128, 128), label).toBe(255);
    }
  });

  it('clears an enclosed gap of the background colour only when asked, for text-free pictures', async () => {
    const input = await svg(
      300,
      300,
      '<circle cx="150" cy="150" r="90" fill="#43a047"/><circle cx="150" cy="150" r="30" fill="#ffffff"/>'
    );

    const kept = await decode(await normalizeEmojiImage(input));
    const cleared = await decode(await normalizeEmojiImage(input, { clearEnclosedGaps: true }));

    expect(kept.alphaAt(128, 128)).toBe(255);
    expect(cleared.alphaAt(128, 128)).toBe(0);
    expect(cleared.alphaAt(128, 40)).toBe(255);
  });

  it('drops the light grid dashes a Gemini sheet leaves at the cell edge', async () => {
    const dashes = Array.from(
      { length: 20 },
      (_, i) => `<rect x="${i * 30}" y="2" width="15" height="2" fill="#d6d6d6"/>`
    ).join('');
    const input = await svg(
      600,
      600,
      `${dashes}<circle cx="300" cy="320" r="150" fill="#fb8c00"/>`
    );

    const { box } = await decode(await normalizeEmojiImage(input));

    // A kept dash row would stretch the box to the top of the cell and push the circle down.
    expect(Math.abs(box.top - (255 - box.bottom))).toBeLessThanOrEqual(2);
  });

  it('removes transparency of a transparent-background source the same way as white', async () => {
    const input = await svg(400, 400, '<circle cx="300" cy="100" r="60" fill="#8e24aa"/>', 'none');

    const { alphaAt, box } = await decode(await normalizeEmojiImage(input));

    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(128, 128)).toBe(255);
    expect(box.right - box.left).toBeGreaterThan(205);
  });

  it('keeps a white object on a transparent background', async () => {
    const input = await svg(
      256,
      256,
      '<rect x="64" y="64" width="128" height="128" fill="#ffffff"/>',
      'none'
    );

    const { alphaAt, box } = await decode(await normalizeEmojiImage(input));

    expect(alphaAt(128, 128)).toBe(255);
    expect(alphaAt(0, 0)).toBe(0);
    expect(box.right - box.left).toBeGreaterThan(205);
  });

  it('keeps a white object inside a thin transparent frame', async () => {
    const input = await svg(
      1000,
      1000,
      '<rect x="1" y="1" width="998" height="998" fill="#ffffff"/>',
      'none'
    );

    const { alphaAt } = await decode(await normalizeEmojiImage(input));

    expect(alphaAt(128, 128)).toBe(255);
  });

  it('keeps a white object in a thin transparent frame on a large picture too', async () => {
    for (const side of [2048, 4096]) {
      const input = await svg(
        side,
        side,
        `<rect x="1" y="1" width="${side - 2}" height="${side - 2}" fill="#ffffff"/>`,
        'none'
      );

      const { alphaAt } = await decode(await normalizeEmojiImage(input));

      expect(alphaAt(128, 128), String(side)).toBe(255);
    }
  });

  it('rejects an evenly semi-transparent white canvas as empty', async () => {
    for (const alpha of [0.97, 0.5, 0.12, 0.1]) {
      const input = await sharp({
        create: {
          width: 256,
          height: 256,
          channels: 4,
          background: { r: 255, g: 255, b: 255, alpha },
        },
      })
        .png()
        .toBuffer();

      await expect(normalizeEmojiImage(input), String(alpha)).rejects.toBeInstanceOf(
        EmptyEmojiImageError
      );
    }
  });

  it('rejects a fully transparent picture', async () => {
    const input = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();

    await expect(normalizeEmojiImage(input)).rejects.toBeInstanceOf(EmptyEmojiImageError);
  });

  it('refuses a picture above the pixel limit before decoding it', async () => {
    // A tiny compressed PNG that would decode to 5000 × 5000 pixels.
    const input = await sharp({
      create: { width: 5000, height: 5000, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();

    await expect(normalizeEmojiImage(input)).rejects.toBeInstanceOf(EmojiImageTooLargeError);
  });

  it('scales a large accepted picture down before building its masks', async () => {
    const input = await svg(3000, 3000, '<circle cx="1500" cy="1500" r="900" fill="#e53935"/>');

    const rawDimensions: Array<{ width: number; height: number }> = [];
    const prototype = Object.getPrototypeOf(sharp());
    const originalRaw = prototype.raw;
    const rawSpy = vi.spyOn(prototype, 'raw').mockImplementation(function (
      this: ReturnType<typeof sharp>,
      ...args: unknown[]
    ) {
      const pipeline = originalRaw.apply(this, args);
      const originalToBuffer = pipeline.toBuffer;
      pipeline.toBuffer = function (this: ReturnType<typeof sharp>, ...bufferArgs: unknown[]) {
        const result = originalToBuffer.apply(this, bufferArgs);
        return result.then((output: { info?: { width: number; height: number } }) => {
          if (output.info)
            rawDimensions.push({ width: output.info.width, height: output.info.height });
          return output;
        });
      };
      return pipeline;
    });
    let output: Buffer;
    try {
      output = await normalizeEmojiImage(input);
    } finally {
      rawSpy.mockRestore();
    }
    expect(rawDimensions[0]).toEqual({ width: 1024, height: 1024 });
    const { info, alphaAt } = await decode(output);

    expect(info.width).toBe(NORMALIZED_EMOJI_SIZE);
    expect(alphaAt(128, 128)).toBe(255);
  });

  it('keeps a dark object that touches the edge of the picture', async () => {
    const input = await svg(
      300,
      300,
      '<rect x="0" y="100" width="150" height="100" fill="#3e2723"/>'
    );

    const { alphaAt } = await decode(await normalizeEmojiImage(input));

    expect(alphaAt(128, 128)).toBe(255);
  });

  it('rejects a picture with nothing but background', async () => {
    const input = await svg(300, 300, '');

    await expect(normalizeEmojiImage(input)).rejects.toBeInstanceOf(EmptyEmojiImageError);
  });
});
