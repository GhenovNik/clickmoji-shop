import type { Locale } from '@/i18n/config';

// Reads the text of a photo or a screenshot in the browser. The picture and everything made from
// it stay on the device: nothing here sends it anywhere.

export const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Refused above this. Phones make photos of 12, 24, 48, 50 and 64 megapixels. */
export const MAX_PICTURE_PIXELS = 65_000_000;
/** Scaled down to this: enough for the small print of a whole page, and light for a phone. */
export const MAX_RECOGNIZED_PIXELS = 8_000_000;
/** For the whole reading, with the first download of the recognizer (about 4.5 MB). */
export const READING_TIMEOUT_MS = 120_000;

/** Written by scripts/prepare-ocr.mjs. */
const OCR_PATH = '/ocr-v7';
const languages = { en: 'eng', ru: 'rus', es: 'spa' } satisfies Record<Locale, string>;

/** What did not work: the picture itself, loading the recognizer, reading, or no text was found. */
export type PictureFailure = 'picture' | 'recognizer' | 'reading' | 'empty';

export class PictureTextError extends Error {
  constructor(
    readonly reason: PictureFailure,
    options?: ErrorOptions
  ) {
    super(`Picture text: ${reason}`, options);
    this.name = 'PictureTextError';
  }
}

/** The size to recognize a picture at, or null when it cannot be accepted. */
export function recognizedSize(width: number, height: number) {
  const pixels = width * height;
  if (!pixels || pixels > MAX_PICTURE_PIXELS) return null;
  const scale = Math.min(1, Math.sqrt(MAX_RECOGNIZED_PIXELS / pixels));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/**
 * `onHeld` gets the way to let the picture go. A stop calls it at once: the browser may never
 * finish a decoding or a PNG, and a photo of a phone must not stay in memory for it.
 */
async function preparePicture(file: File, onHeld: (release: () => void) => void): Promise<Blob> {
  if (!PICTURE_TYPES.includes(file.type) || !file.size || file.size > MAX_FILE_BYTES) {
    throw new Error('Unsupported file');
  }
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  const image = new Image();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    image.onload = image.onerror = () => {};
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
    // iOS keeps the memory of a canvas until it is resized.
    canvas.width = canvas.height = 0;
  };
  onHeld(release);
  try {
    // An <img> knows its size before the pixels are decoded, and both its size and drawImage()
    // follow the EXIF orientation. The copy on the canvas has no EXIF left to apply twice.
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('Unreadable picture'));
      image.src = url;
    });
    const size = recognizedSize(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext('2d');
    if (!size || !context) throw new Error('Unsupported picture size');
    canvas.width = size.width;
    canvas.height = size.height;
    // Black text on a transparent background would otherwise be read as black on black.
    context.fillStyle = 'white';
    context.fillRect(0, 0, size.width, size.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, size.width, size.height);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('The picture could not be drawn');
    return png;
  } finally {
    release();
  }
}

/**
 * tesseract.js hands out its Worker only after everything has loaded, and never if a language file
 * fails, but a stop has to end it before that. createWorker() makes the Worker synchronously, so
 * the constructor is watched for the length of that call only.
 */
function watchWorker<T>(start: () => T, onStarted: (worker: Worker) => void): T {
  const NativeWorker = globalThis.Worker;
  globalThis.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      onStarted(this);
    }
  };
  try {
    return start();
  } finally {
    globalThis.Worker = NativeWorker;
  }
}

/**
 * The text on the picture. Rejects with a PictureTextError, or with the reason of the signal at
 * once when it is aborted; either way the worker is terminated and nothing goes on behind it.
 */
export async function readPictureText(
  file: File,
  locale: Locale,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted();
  let stage: PictureFailure = 'picture';
  let over = false;
  let worker: Worker | undefined;
  let releasePicture: (() => void) | undefined;
  let stop!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = reject;
  });
  const onAbort = () => stop(signal.reason);
  signal.addEventListener('abort', onAbort);
  const timer = setTimeout(() => stop(new Error('Timed out')), READING_TIMEOUT_MS);
  const enter = (next: PictureFailure) => {
    if (over) throw new Error('Stopped');
    stage = next;
  };

  const read = async () => {
    const picture = await preparePicture(file, (release) => {
      releasePicture = release;
    });
    enter('recognizer');
    const { createWorker, OEM } = await import('tesseract.js');
    enter('recognizer');
    const base = new URL(OCR_PATH, window.location.origin).href;
    const recognizer = await watchWorker(
      () =>
        createWorker(languages[locale], OEM.LSTM_ONLY, {
          workerPath: `${base}/worker.min.js`,
          workerBlobURL: false,
          corePath: base,
          langPath: base,
          cachePath: 'clickmoji-ocr-v7',
          // The only sign of a language file that did not load: createWorker() never settles then.
          errorHandler: (error: unknown) => stop(new Error(String(error))),
        }),
      (started) => {
        worker = started;
        started.addEventListener('error', () => stop(new Error('The worker failed')));
      }
    );
    enter('reading');
    const { data } = await recognizer.recognize(picture);
    const text = data.text.trim();
    if (!text) enter('empty');
    return text;
  };

  try {
    const text = await Promise.race([read(), stopped]);
    if (!text) throw new Error('No text');
    return text;
  } catch (cause) {
    if (signal.aborted) throw signal.reason;
    throw new PictureTextError(stage, { cause });
  } finally {
    over = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    worker?.terminate();
    releasePicture?.();
  }
}
