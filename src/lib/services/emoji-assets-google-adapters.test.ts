import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeEmojiImage } from './emoji-image-normalize';
import { getEmojiGenerationPrompt } from '@/lib/prompts/emoji-generation';
import {
  candidateWith,
  generateContentResponse,
  imagePart,
  onePixelPng,
  REFUSED_PNG,
  restoreEnv,
  setEnv,
  snapshotEnv,
  SYNTHETIC_GOOGLE_KEY,
  textPart,
  TINY_PNG_BASE64,
  TINY_PNG_BYTES,
} from '@/test/emoji-image-fixtures';

const sdk = vi.hoisted(() => ({
  constructorCalls: [] as Array<Record<string, unknown>>,
  generateImagesCalls: [] as Array<Record<string, unknown>>,
  generateContentCalls: [] as Array<Record<string, unknown>>,
  generateImagesImpl: (() => undefined) as (params: Record<string, unknown>) => unknown,
  generateContentImpl: (() => undefined) as (params: Record<string, unknown>) => unknown,
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class GoogleGenAIDouble {
    models = {
      generateImages: async (params: Record<string, unknown>) => {
        sdk.generateImagesCalls.push(params);
        return sdk.generateImagesImpl(params);
      },
      generateContent: async (params: Record<string, unknown>) => {
        sdk.generateContentCalls.push(params);
        return sdk.generateContentImpl(params);
      },
    };

    constructor(options: Record<string, unknown>) {
      sdk.constructorCalls.push(options);
    }
  },
}));

vi.mock('openai', () => ({
  default: class OpenAIDouble {
    images = {
      generate: async () => {
        throw new Error('OpenAI must not be called in this test');
      },
    };

    constructor(options: Record<string, unknown>) {
      sdk.constructorCalls.push(options);
    }
  },
}));

const { generateEmojiImage } = await import('./emoji-assets');

const PRODUCT = 'Milk';
const DESCRIPTION = 'cold carton';
const GENERATION_INPUT = { productName: PRODUCT, description: DESCRIPTION };

const envSnapshot = snapshotEnv();

function generateWithGoogleModel(model: string) {
  setEnv({ GOOGLE_IMAGE_MODEL: model });
  return generateEmojiImage(GENERATION_INPUT);
}

beforeEach(() => {
  sdk.constructorCalls.length = 0;
  sdk.generateImagesCalls.length = 0;
  sdk.generateContentCalls.length = 0;
  sdk.generateImagesImpl = () => ({
    generatedImages: [{ image: { imageBytes: TINY_PNG_BASE64 } }],
  });
  sdk.generateContentImpl = () => generateContentResponse(candidateWith([imagePart()], 'STOP'));
  // IMAGEN_MODEL differs from every GOOGLE_IMAGE_MODEL used below, so a base run cannot pass by
  // coincidence: the new path must take the model id from GOOGLE_IMAGE_MODEL only.
  setEnv({
    AI_PROVIDER: undefined,
    IMAGEN_MODEL: 'legacy-shim-model',
    GOOGLE_IMAGE_MODEL: undefined,
    OPENAI_IMAGE_MODEL: undefined,
    GOOGLE_GENAI_API_KEY: SYNTHETIC_GOOGLE_KEY,
  });
});

afterEach(() => {
  restoreEnv(envSnapshot);
  vi.restoreAllMocks();
});

const ACCEPTED_MODELS: Array<{ model: string; adapter: 'generateContent' }> = [
  { model: 'gemini-3.1-flash-image', adapter: 'generateContent' },
  { model: 'gemini-3.1-flash-image\n', adapter: 'generateContent' },
];

describe('AC-3 Google adapter selection by supported priced models', () => {
  for (const accepted of ACCEPTED_MODELS) {
    it(`routes ${JSON.stringify(accepted.model)} to ${accepted.adapter}`, async () => {
      const result = await generateWithGoogleModel(accepted.model);
      const expectedModel = accepted.model.trim();

      expect(sdk.constructorCalls).toEqual([{ apiKey: SYNTHETIC_GOOGLE_KEY }]);
      expect(sdk.generateContentCalls).toHaveLength(1);
      expect(sdk.generateContentCalls[0]?.model).toBe(expectedModel);
      expect(sdk.generateImagesCalls).toHaveLength(0);
      expect(result.model).toBe(expectedModel);
    });
  }

  // Unproven / retired / unpriced / unknown-bound model IDs must be rejected before SDK construction.
  const REJECTED_MODELS = [
    'gemini-3.1-flash-lite-image',
    'gemini-2.5-flash-image',
    'gemini-2.5-flash-image-preview',
    'gemini-3-pro-image',
    'imagen-4.0-generate-001',
    'imagen-4.0-fast-generate-001',
    'imagen-4.0-ultra-generate-001',
    'imagen-5.0-generate-preview',
    'gemini-99-unknown-image',
    'gemini-image',
    'gemini-imagen',
    'gemini-3.1-flash-noimage',
    'gemini--image',
    'gemini-3.1-flash-image-',
    'models/gemini-3.1-flash-image',
    'Gemini-3.1-Flash-Image',
    'gemini-3.1 flash-image',
    'gemini-3.1-flash-\nimage',
    'gemini-2.5-flash',
    'dall-e-3',
    'foo',
    'imagen-',
    'imagen--4',
    'imagen-4.0-',
    'imagen-4.0-generate-001-',
    'Imagen-4.0-generate-001',
    'imagen-4.0\ngenerate-001',
    'imagen-4.0-generate-001\nfoo',
    'gemini-3.1-flash-image\nfoo',
    'foo\ngemini-3.1-flash-image',
  ];

  for (const rejected of REJECTED_MODELS) {
    it(`rejects ${JSON.stringify(rejected)} with a configuration error before any SDK call`, async () => {
      const generation = generateWithGoogleModel(rejected);

      await expect(generation).rejects.toThrow(/GOOGLE_IMAGE_MODEL/);
      await expect(generation).rejects.toThrow(
        new RegExp(`value "${rejected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
      );
      expect(sdk.constructorCalls).toHaveLength(0);
      expect(sdk.generateImagesCalls).toHaveLength(0);
      expect(sdk.generateContentCalls).toHaveLength(0);
    });
  }
});

describe('AC-4 generateContent request shape and image part selection', () => {
  it('calls generateContent with exactly the documented parameters', async () => {
    await generateWithGoogleModel('gemini-3.1-flash-image');

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateContentCalls[0]).toEqual({
      model: 'gemini-3.1-flash-image',
      contents: getEmojiGenerationPrompt(PRODUCT, DESCRIPTION),
      config: {
        candidateCount: 1,
        responseModalities: ['IMAGE'],
        maxOutputTokens: 32_768,
        httpOptions: {
          extraBody: {
            generationConfig: {
              responseFormat: {
                image: { mimeType: 'IMAGE_PNG', aspectRatio: 'ASPECT_RATIO_ONE_BY_ONE' },
              },
            },
          },
        },
      },
    });
  });

  it('returns the final image part after text and thought parts', async () => {
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith([textPart(), imagePart({ thought: true }), imagePart()], 'STOP')
      );

    const result = await generateWithGoogleModel('gemini-3.1-flash-image');

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(result.imageBuffer.equals(TINY_PNG_BYTES)).toBe(true);
  });

  it('returns the first final image part when several are present', async () => {
    const firstPng = (await sharp(TINY_PNG_BYTES).resize(2, 2).png().toBuffer()).toString('base64');
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith(
          [imagePart({ inlineData: { mimeType: 'image/png', data: firstPng } }), imagePart()],
          'STOP'
        )
      );

    const result = await generateWithGoogleModel('gemini-3.1-flash-image');

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(result.imageBuffer.toString('base64')).toBe(firstPng);
  });
});

describe('AC-5 generateContent response classification', () => {
  const BLOCKED_FINISH_REASONS = [
    'SAFETY',
    'RECITATION',
    'BLOCKLIST',
    'PROHIBITED_CONTENT',
    'SPII',
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'IMAGE_RECITATION',
  ];

  const INCOMPLETE_FINISH_REASONS = [
    'NO_IMAGE',
    'IMAGE_OTHER',
    'MAX_TOKENS',
    'LANGUAGE',
    'OTHER',
    'MALFORMED_FUNCTION_CALL',
    'UNEXPECTED_TOOL_CALL',
    'FINISH_REASON_UNSPECIFIED',
  ];

  it('classifies a response without candidates as blocked-prompt with blockReason', async () => {
    sdk.generateContentImpl = () => ({ promptFeedback: { blockReason: 'SAFETY' } });

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(
      /blocked-prompt.*SAFETY/
    );
  });

  it('classifies an empty candidates array without blockReason as blocked-prompt none', async () => {
    sdk.generateContentImpl = () => ({ candidates: [] });

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(
      /blocked-prompt.*none/
    );
  });

  for (const finishReason of BLOCKED_FINISH_REASONS) {
    it(`classifies finishReason ${finishReason} as blocked even with a valid PNG`, async () => {
      sdk.generateContentImpl = () =>
        generateContentResponse(candidateWith([imagePart()], finishReason));

      await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(
        new RegExp(`blocked.*${finishReason}`)
      );
    });
  }

  for (const finishReason of INCOMPLETE_FINISH_REASONS) {
    it(`classifies finishReason ${finishReason} as incomplete even with a valid PNG`, async () => {
      sdk.generateContentImpl = () =>
        generateContentResponse(candidateWith([imagePart()], finishReason));

      await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(
        new RegExp(`incomplete.*${finishReason}`)
      );
    });
  }

  it('classifies an unknown finishReason as incomplete', async () => {
    sdk.generateContentImpl = () => generateContentResponse(candidateWith([imagePart()], 'WAT'));

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(
      /incomplete.*WAT/
    );
  });

  it('classifies a candidate without content as no-image', async () => {
    sdk.generateContentImpl = () => generateContentResponse({ finishReason: 'STOP' });

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/no-image/);
  });

  it('classifies a text-only candidate as no-image', async () => {
    sdk.generateContentImpl = () => generateContentResponse(candidateWith([textPart()], 'STOP'));

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/no-image/);
  });

  it('classifies a thought-only image candidate as no-image', async () => {
    sdk.generateContentImpl = () =>
      generateContentResponse(candidateWith([imagePart({ thought: true })], 'STOP'));

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/no-image/);
  });

  function receive(bytes: Buffer, mimeType?: string) {
    const inlineData = { mimeType, data: bytes.toString('base64') };
    sdk.generateContentImpl = () =>
      generateContentResponse(candidateWith([imagePart({ inlineData })], 'STOP'));
    return generateWithGoogleModel('gemini-3.1-flash-image');
  }

  it.each(['image/jpeg', undefined])('accepts PNG declared as %s', async (mimeType) => {
    const { imageBuffer } = await receive(TINY_PNG_BYTES, mimeType);
    expect(imageBuffer).toEqual(TINY_PNG_BYTES);
  });

  it.each(['png', 'jpeg', 'webp'] as const)(
    'returns PNG and removes the white field of a real opaque %s',
    async (format) => {
      const shape = sharp(
        Buffer.from(
          '<svg width="128" height="128"><rect width="128" height="128" fill="white"/>' +
            '<circle cx="64" cy="64" r="40" fill="red"/></svg>'
        )
      ).removeAlpha();
      const bytes = await shape.toFormat(format).toBuffer();
      const { imageBuffer } = await receive(bytes, `image/${format}`);
      expect(await sharp(imageBuffer).metadata()).toMatchObject({ format: 'png', hasAlpha: false });
      const normalized = await normalizeEmojiImage(imageBuffer);
      const alpha = await sharp(normalized).extractChannel(3).raw().toBuffer();
      // Inside the crop, but outside the circle: padding alone cannot satisfy this.
      expect(alpha[40 * 256 + 40]).toBe(0);
      expect(alpha[128 * 256 + 128]).toBe(255);
      expect(sdk.generateContentCalls).toHaveLength(1);
    }
  );

  it('trusts WebP alpha over a wrong PNG label and retains a white object', async () => {
    const bytes = await sharp(
      Buffer.from('<svg width="64" height="64"><circle cx="32" cy="32" r="20" fill="white"/></svg>')
    )
      .webp({ lossless: true })
      .toBuffer();
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { imageBuffer } = await receive(bytes, 'image/png');
    expect(await sharp(imageBuffer).metadata()).toMatchObject({ format: 'png', hasAlpha: true });
    const normalized = await normalizeEmojiImage(imageBuffer);
    const alpha = await sharp(normalized).extractChannel(3).raw().toBuffer();
    expect(alpha[128 * 256 + 128]).toBe(255);
    expect(alpha[40 * 256 + 40]).toBe(0);
    expect(log).toHaveBeenCalledWith('Emoji image format:', {
      mimeType: 'image/png',
      detectedFormat: 'webp',
    });
  });

  it('rejects a foreign image and logs no arbitrary MIME, payload or key', async () => {
    const bytes = await sharp(TINY_PNG_BYTES).gif().toBuffer();
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(receive(bytes, `image/${SYNTHETIC_GOOGLE_KEY}`)).rejects.toMatchObject({
      kind: 'unsupported-format',
    });
    expect(log.mock.calls).toEqual([
      ['Emoji image format:', { mimeType: 'other', detectedFormat: 'gif' }],
    ]);
  });

  it('rejects a truncated PNG even with its signature and header intact', async () => {
    await expect(receive(TINY_PNG_BYTES.subarray(0, 45), 'image/png')).rejects.toMatchObject({
      kind: 'invalid-png',
    });
  });

  it.each(REFUSED_PNG)('rejects a PNG with %s', async (_, bytes) => {
    await expect(receive(bytes, 'image/jpeg')).rejects.toMatchObject({ kind: 'invalid-png' });
    expect(sdk.generateContentCalls).toHaveLength(1);
  });

  it.each([
    ['RGB', 3, 255],
    ['RGBA', 4, 128],
  ] as const)('keeps the bytes and alpha of a real %s PNG', async (_, channels, alpha) => {
    const background = { r: 255, g: 0, b: 0, alpha: alpha / 255 };
    const bytes = await sharp({ create: { width: 8, height: 8, channels, background } })
      .png()
      .toBuffer();
    expect(bytes[25]).toBe(channels === 3 ? 2 : 6); // IHDR color type
    const { imageBuffer } = await receive(bytes, 'image/png');
    expect(imageBuffer).toEqual(bytes);
    expect((await sharp(imageBuffer).ensureAlpha().raw().toBuffer()).at(-1)).toBe(alpha);
  });

  const red = [255, 0, 0];
  const redIsClear: [string, number[]] = ['tRNS', [0, 255, 0, 0, 0, 0]];

  it.each([
    ['RGB tRNS', onePixelPng(2, red, [redIsClear]), 0],
    [
      'gAMA and sBIT after IDAT',
      onePixelPng(
        2,
        red,
        [],
        [
          ['gAMA', [0, 0, 177, 143]],
          ['sBIT', [8, 8, 8]],
        ]
      ),
      255,
    ],
    ['a suggested palette in RGB', onePixelPng(2, red, [['PLTE', [0, 0, 255]]]), 255],
    ['a suggested palette in RGBA', onePixelPng(6, [...red, 128], [['PLTE', [0, 0, 255]]]), 128],
  ] as const)('accepts %s and keeps the pixel', async (_, bytes, alpha) => {
    const { imageBuffer } = await receive(bytes, 'image/png');
    expect(imageBuffer).toEqual(bytes);
    const pixel = await sharp(imageBuffer).ensureAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([...red, alpha]);
  });

  it.each([
    ['duplicate tRNS', onePixelPng(2, red, [redIsClear, redIsClear])],
    ['tRNS in RGBA', onePixelPng(6, [...red, 255], [redIsClear])],
    ['short RGB tRNS', onePixelPng(2, red, [['tRNS', [0, 255]]])],
    ['RGB tRNS sample overflow', onePixelPng(2, red, [['tRNS', [0, 0, 0, 0, 1, 0]]])],
    ['an unknown critical chunk', onePixelPng(2, red, [['ABCD', []]])],
    [
      'IDAT split by a suggested palette',
      onePixelPng(
        2,
        red,
        [],
        [
          ['PLTE', [0, 0, 255]],
          ['IDAT', []],
        ]
      ),
    ],
  ] as const)('rejects %s', async (_, bytes) => {
    await expect(receive(bytes, 'image/png')).rejects.toMatchObject({ kind: 'invalid-png' });
  });

  it('requires a single terminal IEND with no trailing chunks', async () => {
    const bytes = Buffer.concat([TINY_PNG_BYTES, TINY_PNG_BYTES.subarray(-12)]);
    await expect(receive(bytes, 'image/png')).rejects.toMatchObject({ kind: 'invalid-png' });
  });

  it.each(['jpeg', 'webp'] as const)('rejects a corrupt %s', async (format) => {
    const bytes = await sharp(TINY_PNG_BYTES).toFormat(format).toBuffer();
    await expect(receive(bytes.subarray(0, 16), `image/${format}`)).rejects.toMatchObject({
      kind: 'unsupported-format',
    });
  });

  it('enforces the normalizer pixel limit before converting a compact JPEG', async () => {
    const bytes = await sharp({
      create: { width: 4097, height: 4096, channels: 3, background: 'red' },
    })
      .jpeg()
      .toBuffer();
    await expect(receive(bytes, 'image/jpeg')).rejects.toMatchObject({ kind: 'too-large' });
  });

  it('enforces the byte limit before converting JPEG', async () => {
    const jpeg = await sharp(TINY_PNG_BYTES).jpeg().toBuffer();
    const bytes = Buffer.concat([jpeg, Buffer.alloc(10 * 1024 * 1024)]);
    await expect(receive(bytes, 'image/jpeg')).rejects.toMatchObject({ kind: 'too-large' });
  });

  it('classifies empty image data as empty-image', async () => {
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith([imagePart({ inlineData: { mimeType: 'image/png', data: '' } })], 'STOP')
      );

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/empty-image/);
  });

  it('classifies an image part without a data field as empty-image', async () => {
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith([imagePart({ inlineData: { mimeType: 'image/png' } })], 'STOP')
      );

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/empty-image/);
  });

  it('classifies base64 data decoding to an empty buffer as empty-image', async () => {
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith([imagePart({ inlineData: { mimeType: 'image/png', data: '=' } })], 'STOP')
      );

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/empty-image/);
  });

  it('classifies non-PNG bytes declared as image/png as invalid-png', async () => {
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith(
          [
            imagePart({
              inlineData: {
                mimeType: 'image/png',
                data: Buffer.from('not a png').toString('base64'),
              },
            }),
          ],
          'STOP'
        )
      );

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/invalid-png/);
  });

  it('classifies an image larger than 10 MiB as too-large', async () => {
    const oversized = Buffer.concat([TINY_PNG_BYTES, Buffer.alloc(10 * 1024 * 1024)]).toString(
      'base64'
    );
    sdk.generateContentImpl = () =>
      generateContentResponse(
        candidateWith(
          [imagePart({ inlineData: { mimeType: 'image/png', data: oversized } })],
          'STOP'
        )
      );

    await expect(generateWithGoogleModel('gemini-3.1-flash-image')).rejects.toThrow(/too-large/);
  });
});
