import sharp from 'sharp';

// Offline acceptance of generated emoji pictures (AGE-1465, full generation). Pure checks: no network,
// no database, no generator. The CLI (scripts/emoji-acceptance.ts) feeds them the normalized pictures
// that the import itself would upload, so a picture that passes here is the one that would be imported.

export const ACCEPTANCE_LIMITS = {
  // Side of the normalized square, in pixels.
  size: 256,
  // Largest normalized WebP, in bytes.
  maxBytes: 30_000,
  // Outer frame that must be transparent: every pixel of the ring of this width has alpha <= edgeAlphaMax.
  edgeWidth: 4,
  edgeAlphaMax: 16,
  // White backing: opaque pixels (alpha >= solidAlpha) whose channels are all >= whiteMin count as white.
  solidAlpha: 128,
  whiteMin: 235,
  // A backing is a rectangle that spans at least backingSideShare of the square on both axes and in
  // which at least backingFillShare of the bounding box is opaque white. A round or irregular white
  // object leaves transparent corners and stays below the fill share; a square white object cannot be
  // told apart from a backing and is sent to manual review (fail closed).
  backingSideShare: 0.6,
  backingFillShare: 0.9,
} as const;

export type Locale = 'ru' | 'en';

export type CellReason =
  | 'missing'
  | 'normalize-error'
  | 'not-decodable'
  | 'not-webp'
  | 'wrong-size'
  | 'too-large'
  | 'empty'
  | 'edge-not-transparent'
  | 'white-backing'
  | 'ocr-text'
  | 'ocr-error'
  | 'ocr-unavailable';

export type PictureCheck = {
  reasons: CellReason[];
  bytes: number;
  width: number;
  height: number;
  format?: string;
  // Largest alpha found in the transparent-edge ring (0 for an empty picture).
  edgeMaxAlpha: number;
  // Share of the content bounding box that is opaque white (0 when there is no content).
  whiteFillShare: number;
  // Bounding box of opaque content, in pixels: [left, top, right, bottom) or null.
  contentBox: [number, number, number, number] | null;
};

// Structural and pixel checks of one normalized picture (a WebP buffer from normalizeEmojiImage).
export async function checkPicture(webp: Buffer): Promise<PictureCheck> {
  const result: PictureCheck = {
    reasons: [],
    bytes: webp.byteLength,
    width: 0,
    height: 0,
    edgeMaxAlpha: 0,
    whiteFillShare: 0,
    contentBox: null,
  };
  let data: Buffer;
  let width: number;
  let height: number;
  try {
    const meta = await sharp(webp).metadata();
    result.format = meta.format;
    width = meta.width ?? 0;
    height = meta.height ?? 0;
    result.width = width;
    result.height = height;
    const raw = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    data = raw.data;
    width = raw.info.width;
    height = raw.info.height;
    result.width = width;
    result.height = height;
  } catch {
    result.reasons.push('not-decodable');
    return result;
  }

  if (result.format !== 'webp') result.reasons.push('not-webp');
  if (width !== ACCEPTANCE_LIMITS.size || height !== ACCEPTANCE_LIMITS.size) {
    result.reasons.push('wrong-size');
  }
  if (result.bytes > ACCEPTANCE_LIMITS.maxBytes) result.reasons.push('too-large');

  const ring = ACCEPTANCE_LIMITS.edgeWidth;
  let edgeMax = 0;
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (x < ring || y < ring || x >= width - ring || y >= height - ring) {
        if (alpha > edgeMax) edgeMax = alpha;
      }
      if (alpha >= ACCEPTANCE_LIMITS.solidAlpha) {
        if (x < left) left = x;
        if (y < top) top = y;
        if (x + 1 > right) right = x + 1;
        if (y + 1 > bottom) bottom = y + 1;
      }
    }
  }
  result.edgeMaxAlpha = edgeMax;
  if (edgeMax > ACCEPTANCE_LIMITS.edgeAlphaMax) result.reasons.push('edge-not-transparent');

  if (right === 0) {
    result.reasons.push('empty');
    return result;
  }
  result.contentBox = [left, top, right, bottom];
  const boxW = right - left;
  const boxH = bottom - top;
  let white = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4;
      if (
        data[i + 3] >= ACCEPTANCE_LIMITS.solidAlpha &&
        data[i] >= ACCEPTANCE_LIMITS.whiteMin &&
        data[i + 1] >= ACCEPTANCE_LIMITS.whiteMin &&
        data[i + 2] >= ACCEPTANCE_LIMITS.whiteMin
      ) {
        white++;
      }
    }
  }
  result.whiteFillShare = white / (boxW * boxH);
  const spansSquare =
    boxW >= ACCEPTANCE_LIMITS.backingSideShare * width &&
    boxH >= ACCEPTANCE_LIMITS.backingSideShare * height;
  if (spansSquare && result.whiteFillShare >= ACCEPTANCE_LIMITS.backingFillShare) {
    result.reasons.push('white-backing');
  }
  return result;
}

// A text on a picture, from the OCR of its visible area: any recognised string with a letter or a digit.
export function hasReadableText(texts: string[]): boolean {
  return texts.some((text) => /[\p{L}\p{N}]/u.test(text));
}

// OCR adapter. It returns the recognised strings per picture ref. It throws on any failure; the caller
// treats a throw as a rejection of the picture (fail closed). OcrUnavailableError means the tool is absent.
export type OcrRecognizer = (
  items: { ref: string; png: Buffer }[]
) => Promise<Map<string, string[]>>;

export class OcrUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrUnavailableError';
  }
}

// Flattens a normalized transparent picture onto white: the visible area the OCR reads.
export async function flattenForOcr(webp: Buffer): Promise<Buffer> {
  return sharp(webp).flatten({ background: '#ffffff' }).png().toBuffer();
}

export type CellRow = {
  batch: string;
  kind: 'universal' | 'text';
  cell: number;
  name: string;
  locale: Locale;
  ok: boolean;
  reasons: CellReason[];
  bytes?: number;
  edgeMaxAlpha?: number;
  whiteFillShare?: number;
  ocrTexts?: string[];
};

export type BatchDecision = 'accepted' | 'retry' | 'manual';

// Batch-level generation: a batch is accepted only when every row of it passes. The first attempt
// and up to two repeats of the rejected batches are allowed; a batch still rejected after the last
// attempt goes to the manual list.
export const MAX_ATTEMPTS = 3;

export function decideBatch(rows: CellRow[], attempt: number): BatchDecision {
  if (rows.length > 0 && rows.every((row) => row.ok)) return 'accepted';
  return attempt >= MAX_ATTEMPTS ? 'manual' : 'retry';
}

// Human-readable text for the reason codes, in Russian (the status lines and the HTML use it).
export const REASON_TEXT: Record<CellReason, string> = {
  missing: 'картинка не найдена в папке попытки',
  'normalize-error': 'нормализация не удалась (см. лог)',
  'not-decodable': 'файл не декодируется',
  'not-webp': 'не WebP',
  'wrong-size': 'размер не 256×256',
  'too-large': 'больше 30 000 байт',
  empty: 'после нормализации пусто',
  'edge-not-transparent': 'край не прозрачный',
  'white-backing': 'белая прямоугольная подложка',
  'ocr-text': 'OCR нашёл текст на универсальной картинке',
  'ocr-error': 'OCR завершился ошибкой (закрыто по правилу fail closed)',
  'ocr-unavailable': 'OCR недоступен (Apple Vision/Swift)',
};
