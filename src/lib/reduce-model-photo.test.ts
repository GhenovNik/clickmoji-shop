import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_PHOTO_MAX_BYTES, reduceModelPhoto } from './reduce-model-photo';

// What is asked of the canvas. jsdom draws nothing, so the pixels are checked in the browser
// (tests/e2e/personal-pictures.spec.ts).
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const chosen = () => new File([JPEG], 'IMG_holiday.jpg', { type: 'image/jpeg' });
let size = { width: 0, height: 0 };
let sizes: number[] = [];
const drawn: number[][] = [];
const canvases: HTMLCanvasElement[] = [];
const qualities: number[] = [];

beforeEach(() => {
  drawn.length = canvases.length = qualities.length = 0;
  sizes = [100];
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() })
  );
  HTMLImageElement.prototype.decode = vi.fn(async function (this: HTMLImageElement) {
    Object.defineProperty(this, 'naturalWidth', { value: size.width });
    Object.defineProperty(this, 'naturalHeight', { value: size.height });
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    canvases.push(this);
    return {
      fillRect: vi.fn(),
      drawImage: (_image: unknown, ...at: number[]) => drawn.push(at),
    } as unknown as CanvasRenderingContext2D;
  } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done, type, quality) => {
    qualities.push(quality as number);
    const bytes = sizes[Math.min(qualities.length, sizes.length) - 1];
    done(new Blob([new Uint8Array(bytes)], { type }));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('reduceModelPhoto', () => {
  it.each([
    [4000, 3000, 1024, 768],
    [3000, 4000, 768, 1024],
    [1025, 10, 1024, 10],
    [1024, 512, 1024, 512],
    [300, 200, 300, 200],
  ])('%i×%i is drawn whole as %i×%i', async (width, height, toWidth, toHeight) => {
    size = { width, height };
    const result = await reduceModelPhoto(chosen());
    expect('blob' in result && result.blob.type).toBe('image/jpeg');
    expect([canvases[0].width, canvases[0].height]).toEqual([toWidth, toHeight]);
    // The whole picture, so nothing is cropped.
    expect(drawn).toEqual([[0, 0, toWidth, toHeight]]);
  });

  it('lowers the quality until the photo fits, and refuses one that never does', async () => {
    size = { width: 1024, height: 1024 };
    sizes = [MODEL_PHOTO_MAX_BYTES + 1, MODEL_PHOTO_MAX_BYTES];
    expect('blob' in (await reduceModelPhoto(chosen()))).toBe(true);
    expect(qualities).toEqual([0.9, 0.75]);
    sizes = [MODEL_PHOTO_MAX_BYTES + 1];
    expect(await reduceModelPhoto(chosen())).toEqual({ issue: 'PHOTO_TOO_LARGE' });
  });

  it('refuses a HEIC file by its content', async () => {
    const heic = new File([new TextEncoder().encode('....ftypheic....')], 'IMG_1.heic', {
      type: 'image/heic',
    });
    expect(await reduceModelPhoto(heic)).toEqual({ issue: 'PHOTO_TYPE' });
  });
});
