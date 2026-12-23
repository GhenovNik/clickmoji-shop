import { crc32, deflateSync } from 'node:zlib';

export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, 'base64');

function chunk(type: string, data: Buffer) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

// A one-pixel image with valid CRCs, so tests exercise transparency rather than checksum errors.
export function transparencyPng(
  color: 0 | 2 | 3 | 4 | 6,
  alpha: number[],
  placement: 'normal' | 'late' | 'duplicate' | 'before palette' = 'normal'
) {
  const header = Buffer.from(TINY_PNG_BYTES.subarray(16, 29));
  header[9] = color;
  const pixel = { 0: [0], 2: [255, 0, 0], 3: [0], 4: [0, 255], 6: [255, 0, 0, 255] }[color];
  const chunks = [TINY_PNG_BYTES.subarray(0, 8), chunk('IHDR', header)];
  const transparency = chunk('tRNS', Buffer.from(alpha));
  if (placement === 'before palette') chunks.push(transparency);
  if (color === 3) chunks.push(chunk('PLTE', Buffer.from([255, 0, 0])));
  if (placement === 'normal' || placement === 'duplicate') chunks.push(transparency);
  if (placement === 'duplicate') chunks.push(transparency);
  chunks.push(chunk('IDAT', deflateSync(Buffer.from([0, ...pixel]))));
  if (placement === 'late') chunks.push(transparency);
  chunks.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

export const PNG_DAMAGE = [
  'missing IEND',
  'IEND CRC',
  'IDAT CRC',
  'IHDR length',
  'late tRNS',
] as const;

export function damagedPng(damage: (typeof PNG_DAMAGE)[number]) {
  if (damage === 'late tRNS') return transparencyPng(2, [0, 255, 0, 0, 0, 0], 'late');
  // This PNG consists of IHDR, one IDAT, and the 12-byte IEND.
  const png = Buffer.from(TINY_PNG_BYTES);
  if (damage === 'missing IEND') return png.subarray(0, -12);
  if (damage === 'IEND CRC') png[png.length - 1] ^= 1;
  if (damage === 'IDAT CRC') png[png.length - 13] ^= 1;
  if (damage === 'IHDR length') png.writeUInt32BE(0xffffffff, 8);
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
