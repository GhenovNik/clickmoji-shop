import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FILE_BYTES,
  MAX_PICTURE_PIXELS,
  MAX_RECOGNIZED_PIXELS,
  PictureTextError,
  READING_TIMEOUT_MS,
  readPictureText,
  recognizedSize,
} from './picture-text';

// The browser parts (picture, canvas, Worker) and tesseract.js are faked, so that each step ends
// when the test says so. The real ones run in tests/e2e/picture-import.spec.ts.

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Recognizer = { recognize: ReturnType<typeof vi.fn> };
type Options = { errorHandler: (error: unknown) => void; [path: string]: unknown };
const library = vi.hoisted(() => ({ createWorker: vi.fn() }));
vi.mock('tesseract.js', () => ({ createWorker: library.createWorker, OEM: { LSTM_ONLY: 1 } }));

class FakeWorker extends EventTarget {
  terminate = vi.fn();
  constructor(readonly url: string) {
    super();
    workers.push(this);
  }
}

let workers: FakeWorker[];
let images: Array<{
  onload: () => void;
  onerror: () => void;
  removeAttribute: ReturnType<typeof vi.fn>;
}>;
let imageSize: { width: number; height: number };
let holdImage: boolean;
let drawn: Array<{ width: number; height: number }>;
let starting: ReturnType<typeof deferred<Recognizer>>;
let reading: ReturnType<typeof deferred<{ data: { text: string } }>>;
let recognizer: Recognizer;
let abort: AbortController;

const file = (size = 10, type = 'image/png') => {
  const made = new File(['x'], 'list', { type });
  Object.defineProperty(made, 'size', { value: size });
  return made;
};
const read = (picture = file()) => readPictureText(picture, 'ru', abort.signal);
const reasonOf = (result: Promise<string>) =>
  result.then(
    () => 'text',
    (error) => (error instanceof PictureTextError ? error.reason : error)
  );
const started = () => vi.waitFor(() => expect(workers).toHaveLength(1));
const options = () => library.createWorker.mock.calls[0][2] as Options;

beforeEach(() => {
  workers = [];
  images = [];
  drawn = [];
  holdImage = false;
  imageSize = { width: 100, height: 50 };
  abort = new AbortController();
  starting = deferred();
  reading = deferred();
  recognizer = { recognize: vi.fn(() => reading.promise) };
  library.createWorker.mockReset().mockImplementation((_language, _oem, { workerPath }) => {
    new Worker(workerPath);
    return starting.promise;
  });
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal(
    'Image',
    class {
      onload = () => {};
      onerror = () => {};
      naturalWidth = imageSize.width;
      naturalHeight = imageSize.height;
      removeAttribute = vi.fn();
      set src(_url: string) {
        images.push(this);
        if (!holdImage) queueMicrotask(() => this.onload());
      }
    }
  );
  URL.createObjectURL = vi.fn(() => 'blob:picture');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: vi.fn(),
    drawImage: (_image: unknown, _x: number, _y: number, width: number, height: number) =>
      drawn.push({ width, height }),
  } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) =>
    done(new Blob(['png']))
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the size of a picture', () => {
  it('is kept up to the scaling limit and brought under it above', () => {
    expect(recognizedSize(4000, MAX_RECOGNIZED_PIXELS / 4000)).toEqual({
      width: 4000,
      height: 2000,
    });
    const above = recognizedSize(4000, MAX_RECOGNIZED_PIXELS / 4000 + 1)!;
    expect(above.width * above.height).toBeLessThanOrEqual(MAX_RECOGNIZED_PIXELS);
    expect(above.width).toBeLessThan(4000);
    // A 48-megapixel phone photo keeps its shape.
    const photo = recognizedSize(8064, 6048)!;
    expect(photo.width * photo.height).toBeLessThanOrEqual(MAX_RECOGNIZED_PIXELS);
    expect(photo.width / photo.height).toBeCloseTo(8064 / 6048, 2);
  });

  it('is accepted at the limit and refused one pixel above or without pixels', () => {
    expect(recognizedSize(MAX_PICTURE_PIXELS, 1)).not.toBeNull();
    expect(recognizedSize(MAX_PICTURE_PIXELS + 1, 1)).toBeNull();
    expect(recognizedSize(0, 100)).toBeNull();
  });
});

describe('the file', () => {
  it('is accepted at the size limit and gives its text', async () => {
    starting.resolve(recognizer as never);
    reading.resolve({ data: { text: ' Молоко 2 л\nХлеб\n' } });
    await expect(read(file(MAX_FILE_BYTES))).resolves.toBe('Молоко 2 л\nХлеб');
    expect(workers[0].terminate).toHaveBeenCalled();
    expect(globalThis.Worker).toBe(FakeWorker);
  });

  it.each([
    ['one byte above the limit', () => file(MAX_FILE_BYTES + 1)],
    ['empty', () => file(0)],
    ['of another type', () => file(10, 'application/pdf')],
  ])('is refused when it is %s, without loading the recognizer', async (_name, make) => {
    expect(await reasonOf(read(make()))).toBe('picture');
    expect(images).toEqual([]);
    expect(library.createWorker).not.toHaveBeenCalled();
  });

  it('is refused when it does not decode or has too many pixels', async () => {
    holdImage = true;
    const broken = reasonOf(read());
    images[0].onerror();
    expect(await broken).toBe('picture');

    holdImage = false;
    imageSize = { width: MAX_PICTURE_PIXELS + 1, height: 1 };
    expect(await reasonOf(read())).toBe('picture');
    expect(drawn).toEqual([]);
    expect(library.createWorker).not.toHaveBeenCalled();
  });

  it('is scaled down before it is recognized', async () => {
    imageSize = { width: 8064, height: 6048 };
    starting.resolve(recognizer as never);
    reading.resolve({ data: { text: 'Соль' } });
    await read();
    expect(drawn).toEqual([recognizedSize(8064, 6048)]);
  });
});

describe('the recognizer', () => {
  it('takes every file from our own origin', async () => {
    starting.resolve(recognizer as never);
    reading.resolve({ data: { text: 'Соль' } });
    await read();
    const { workerPath, corePath, langPath, workerBlobURL } = options();
    expect(library.createWorker.mock.calls[0][0]).toBe('rus');
    expect({ workerPath, corePath, langPath, workerBlobURL }).toEqual({
      workerPath: `${window.location.origin}/ocr-v7/worker.min.js`,
      corePath: `${window.location.origin}/ocr-v7`,
      langPath: `${window.location.origin}/ocr-v7`,
      workerBlobURL: false,
    });
  });

  it.each<[string, () => void]>([
    ['the library refuses', () => starting.reject('no core')],
    // As in the library: only the error handler hears about it.
    ['a language file fails', () => options().errorHandler('Network error')],
    ['the worker script fails', () => workers[0].dispatchEvent(new Event('error'))],
  ])('is reported as not loaded when %s, and its worker is ended', async (_name, fail) => {
    const result = reasonOf(read());
    await started();
    fail();
    expect(await result).toBe('recognizer');
    expect(workers[0].terminate).toHaveBeenCalled();
  });

  it('is reported as not working where there is no Worker', async () => {
    vi.stubGlobal('Worker', undefined);
    expect(await reasonOf(read())).toBe('recognizer');
  });

  it('tells a failed reading from a picture without text', async () => {
    starting.resolve(recognizer as never);
    const failed = reasonOf(read());
    await vi.waitFor(() => expect(recognizer.recognize).toHaveBeenCalled());
    reading.reject('Error attempting to read image.');
    expect(await failed).toBe('reading');

    reading = deferred();
    reading.resolve({ data: { text: ' \n ' } });
    expect(await reasonOf(read())).toBe('empty');
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalled();
  });
});

describe('a stop', () => {
  it('before the picture is decoded never starts the recognizer', async () => {
    holdImage = true;
    const result = reasonOf(read());
    abort.abort('stop');
    expect(await result).toBe('stop');
    images[0].onload();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(library.createWorker).not.toHaveBeenCalled();
  });

  describe('lets the picture go at once', () => {
    let canvases: HTMLCanvasElement[];
    beforeEach(() => {
      canvases = [];
      const create = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const element = create(tag);
        if (element instanceof HTMLCanvasElement) canvases.push(element);
        return element;
      });
    });
    const expectReleased = () => {
      expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:picture');
      expect(images[0].removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
      expect([canvases[0].width, canvases[0].height]).toEqual([0, 0]);
    };
    const expectNextPictureReads = async () => {
      holdImage = false;
      abort = new AbortController();
      starting.resolve(recognizer as never);
      reading.resolve({ data: { text: 'Соль' } });
      await expect(read()).resolves.toBe('Соль');
    };

    it('while it is being decoded, and a late decoding does nothing', async () => {
      holdImage = true;
      const result = reasonOf(read());
      const [image] = images;
      const lateLoad = image.onload;
      abort.abort('stop');
      expect(await result).toBe('stop');
      expectReleased();
      image.onload();
      image.onerror();
      expect(image.onload).not.toBe(lateLoad);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(drawn).toEqual([]);
      expect(library.createWorker).not.toHaveBeenCalled();
      await expectNextPictureReads();
    });

    it('while its PNG is being made, and a late PNG does nothing', async () => {
      let finish: BlobCallback | undefined;
      vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementationOnce((done) => {
        finish = done;
      });
      const result = reasonOf(read());
      await vi.waitFor(() => expect(finish).toBeDefined());
      expect(canvases[0].width).toBe(100);
      abort.abort('stop');
      expect(await result).toBe('stop');
      expectReleased();
      finish!(new Blob(['png']));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(library.createWorker).not.toHaveBeenCalled();
      expectReleased();
      await expectNextPictureReads();
    });

    it('when the time is over', async () => {
      vi.useFakeTimers();
      holdImage = true;
      const result = reasonOf(read());
      await vi.advanceTimersByTimeAsync(READING_TIMEOUT_MS);
      expect(await result).toBe('picture');
      expectReleased();
    });
  });

  it('ends a worker that is still starting, before it recognizes anything', async () => {
    const result = reasonOf(read());
    await started();
    abort.abort('stop');
    // `starting` is still open here: the stop does not wait for the recognizer to load.
    expect(await result).toBe('stop');
    expect(workers[0].terminate).toHaveBeenCalled();
    starting.resolve(recognizer as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(recognizer.recognize).not.toHaveBeenCalled();
  });

  it('ends a worker that is reading', async () => {
    starting.resolve(recognizer as never);
    const result = reasonOf(read());
    await vi.waitFor(() => expect(recognizer.recognize).toHaveBeenCalled());
    expect(workers[0].terminate).not.toHaveBeenCalled();
    abort.abort('stop');
    expect(await result).toBe('stop');
    expect(workers[0].terminate).toHaveBeenCalled();
  });

  it.each([
    ['starts', 'recognizer', false],
    ['reads', 'reading', true],
  ])('comes by itself when a worker %s for too long', async (_name, reason, ready) => {
    vi.useFakeTimers();
    if (ready) starting.resolve(recognizer as never);
    const result = reasonOf(read());
    await vi.advanceTimersByTimeAsync(READING_TIMEOUT_MS - 1);
    expect(workers).toHaveLength(1);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(reason);
    expect(workers[0].terminate).toHaveBeenCalled();
  });
});
