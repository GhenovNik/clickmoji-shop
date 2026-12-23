import { crc32, deflateSync } from 'node:zlib';

export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, 'base64');

type PngChunk = [type: string, data: number[]];

function chunk(type: string, data: Buffer) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

// A one-pixel image with valid CRCs, so tests exercise the chunks rather than checksum errors.
export function onePixelPng(
  color: 0 | 2 | 3 | 4 | 6,
  pixel: number[],
  beforeData: PngChunk[] = [],
  afterData: PngChunk[] = []
) {
  const header = Buffer.from(TINY_PNG_BYTES.subarray(16, 29));
  header[9] = color;
  const extra = (chunks: PngChunk[]) =>
    chunks.map(([type, data]) => chunk(type, Buffer.from(data)));
  return Buffer.concat([
    TINY_PNG_BYTES.subarray(0, 8),
    chunk('IHDR', header),
    ...extra(beforeData),
    chunk('IDAT', deflateSync(Buffer.from([0, ...pixel]))),
    ...extra(afterData),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Every PNG here must be refused as invalid-png on each path that takes a generated image.
export const REFUSED_PNG: [name: string, bytes: Buffer][] = [
  // TINY_PNG consists of IHDR, one IDAT, and the 12-byte IEND.
  ['missing IEND', TINY_PNG_BYTES.subarray(0, -12)],
  ['a broken IEND CRC', flipped(TINY_PNG_BYTES.length - 1)],
  ['a broken IDAT CRC', flipped(TINY_PNG_BYTES.length - 13)],
  ['an impossible IHDR length', hugeHeaderPng()],
  ['late tRNS', onePixelPng(2, [255, 0, 0], [], [['tRNS', [0, 255, 0, 0, 0, 0]]])],
  // Not RGB or RGBA. All but the second are valid PNGs.
  ['a palette', onePixelPng(3, [0], [['PLTE', [255, 0, 0]]])],
  ['a pixel index past the palette', onePixelPng(3, [1], [['PLTE', [255, 0, 0]]])],
  ['grayscale color', onePixelPng(0, [128])],
  ['gray-alpha color', onePixelPng(4, [128, 255])],
];

function flipped(index: number) {
  const png = Buffer.from(TINY_PNG_BYTES);
  png[index] ^= 1;
  return png;
}

function hugeHeaderPng() {
  const png = Buffer.from(TINY_PNG_BYTES);
  png.writeUInt32BE(0xffffffff, 8);
  return png;
}

export const SYNTHETIC_GOOGLE_KEY = 'synthetic-google-genai-key-for-tests';

export const SYNTHETIC_OPENAI_KEY = 'synthetic-openai-key-for-tests';

export type FakeInlineData = { mimeType?: string; data?: string };

export type FakePart = {
  inlineData?: FakeInlineData;
  thought?: boolean;
  text?: string;
};

export function imagePart(overrides: FakePart = {}): FakePart {
  return { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 }, ...overrides };
}

export function textPart(text = 'thinking about milk'): FakePart {
  return { text };
}

export function candidateWith(parts: FakePart[], finishReason?: string) {
  return { content: { parts }, ...(finishReason === undefined ? {} : { finishReason }) };
}

export function generateContentResponse(candidate: unknown) {
  return { candidates: [candidate] };
}

export const LEGACY_ENV_KEYS = [
  'AI_PROVIDER',
  'IMAGEN_MODEL',
  'GOOGLE_IMAGE_MODEL',
  'OPENAI_IMAGE_MODEL',
  'GOOGLE_GENAI_API_KEY',
  'OPENAI_API_KEY',
];

export function snapshotEnv(keys: string[] = LEGACY_ENV_KEYS) {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

export function restoreEnv(snapshot: Map<string, string | undefined>) {
  for (const [key, value] of snapshot) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

export function setEnv(values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}
