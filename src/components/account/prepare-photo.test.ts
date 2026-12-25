import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PHOTO_FILE_MAX_BYTES } from '@/lib/avatar-photo-format';
import { preparePhoto } from './prepare-photo';

// What is decided before the browser decodes the file; the picture itself is checked in
// tests/e2e/account.spec.ts, because jsdom draws nothing.
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const file = (content: BlobPart, name = 'photo.jpg', type = 'image/jpeg') =>
  new File([content], name, { type });
const created = vi.fn(() => 'blob:fixture');
const revoked = vi.fn();
const decode = vi.fn();

beforeEach(() => {
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: created, revokeObjectURL: revoked }));
  HTMLImageElement.prototype.decode = decode;
  [created, revoked, decode].forEach((mock) => mock.mockClear());
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['text renamed to .jpg', file('text')],
  ['SVG', file('<svg xmlns="http://www.w3.org/2000/svg"/>', 'a.svg', 'image/svg+xml')],
  ['a GIF with the type of a PNG', file('GIF89a....', 'a.png', 'image/png')],
  ['an empty file', file('')],
])('refuses %s by its content', async (_title, chosen) => {
  expect(await preparePhoto(chosen)).toEqual({ issue: 'PHOTO_TYPE' });
  expect(created).not.toHaveBeenCalled();
});

it('refuses an animated WebP', async () => {
  const header = new Uint8Array(30);
  header.set(new TextEncoder().encode('RIFF....WEBPVP8X'));
  header[20] = 0x02;
  expect(await preparePhoto(file(header))).toEqual({ issue: 'PHOTO_ANIMATED' });
});

it('refuses a file above 10 MB without reading it, and reads one of exactly 10 MB', async () => {
  decode.mockRejectedValue(new Error('damaged'));
  const bytes = new Uint8Array(PHOTO_FILE_MAX_BYTES + 1);
  bytes.set(JPEG);
  const large = file(bytes);
  const read = vi.spyOn(large, 'arrayBuffer');
  expect(await preparePhoto(large)).toEqual({ issue: 'PHOTO_FILE_TOO_LARGE' });
  expect(read).not.toHaveBeenCalled();
  expect(await preparePhoto(file(bytes.subarray(1)))).toEqual({ issue: 'PHOTO_TYPE' });
  bytes.copyWithin(1, 0);
  expect(await preparePhoto(file(bytes.subarray(1)))).toEqual({ issue: 'PHOTO_UNREADABLE' });
});

it('refuses a damaged photo and lets its address go', async () => {
  decode.mockRejectedValue(new Error('damaged'));
  expect(await preparePhoto(file(new Uint8Array(JPEG)))).toEqual({ issue: 'PHOTO_UNREADABLE' });
  expect(revoked).toHaveBeenCalledWith('blob:fixture');
});

it('refuses a file that cannot be read', async () => {
  const gone = file(new Uint8Array(JPEG));
  vi.spyOn(gone, 'arrayBuffer').mockRejectedValue(new Error('NotReadableError'));
  expect(await preparePhoto(gone)).toEqual({ issue: 'PHOTO_UNREADABLE' });
});
