// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readPersonalEmojiPress } from './personal-emoji-request';
import {
  isPersonalPicturePath,
  namesPersonalPicture,
  personalPicturePath,
  withoutPersonalPicture,
} from './personal-picture-path';

const ID = '0b0f1f6e-3c1a-4d38-9d59-2f2f3c1c7a11';
const OTHER_ID = '6d1c5a52-9a0e-4c57-8f0b-7e0f3f1b2c22';
type Field = [string, string | Buffer];
/** The fields in their order; the id comes first when they have none. */
async function read(...fields: Field[]) {
  const form = new FormData();
  const own = fields.some(([name]) => name === 'id');
  for (const [name, value] of own ? fields : ([['id', ID], ...fields] as Field[])) {
    form.append(name, typeof value === 'string' ? value : new Blob([new Uint8Array(value)]));
  }
  return readPersonalEmojiPress(new Request('http://localhost', { method: 'POST', body: form }));
}
async function digest(...fields: Field[]) {
  const press = await read(...fields);
  if (typeof press === 'string') throw new Error(press);
  expect(press.digest).toMatch(/^[0-9a-f]{64}$/);
  return press.digest;
}
const photo = (text: string): Field => ['photo', Buffer.from(text)];

describe('the digest of a press (AGE-2098, FR-12)', () => {
  it('AC-8 differs for every other form, category, name, hint and photo', async () => {
    const text = (categoryId: string, name: string): Field[] => [
      ['form', 'text'],
      ['categoryId', categoryId],
      ['name', name],
    ];
    const byPhoto = (categoryId: string, ...rest: Field[]): Field[] => [
      ['form', 'photo'],
      ['categoryId', categoryId],
      ...rest,
    ];
    const photoHash = createHash('sha256').update('jar').digest('hex');
    const requests: Field[][] = [
      text('home', 'jam'),
      text('homej', 'am'),
      text('home', 'jam '),
      text('home', '","jam'),
      text('home', photoHash),
      byPhoto('home', photo('jar')),
      byPhoto('home', photo('jar'), ['hint', '']),
      byPhoto('home', photo('jar'), ['hint', 'null']),
      byPhoto('home', photo('ja'), ['hint', 'r']),
      byPhoto('home', photo('jar'), ['hint', 'jam']),
      byPhoto('homej', photo('jar'), ['hint', 'am']),
      byPhoto('home', photo('jam'), ['hint', 'jar']),
      byPhoto('home', photo('jar'), ['hint', photoHash]),
    ];
    const digests = await Promise.all(requests.map((fields) => digest(...fields)));
    expect(new Set(digests).size).toBe(requests.length);
  });

  const BOTH: [string, Field[]][] = [
    [
      'text',
      [
        ['form', 'text'],
        ['categoryId', 'home'],
        ['name', 'jam'],
      ],
    ],
    ['photo', [['form', 'photo'], ['categoryId', 'home'], photo('jar'), ['hint', 'jam']]],
  ];

  it.each(BOTH)('AC-8 %s: the id is in it, so two presses never look the same', async (_, data) => {
    const first = await digest(['id', ID], ...data);
    expect(await digest(['id', OTHER_ID], ...data)).not.toBe(first);
  });

  it.each(BOTH)('AC-8 %s: one id and one data give one digest in any order', async (_, data) => {
    const fields: Field[] = [['id', ID], ...data];
    const first = await digest(...fields);
    expect(await digest(...fields)).toBe(first);
    expect(await digest(...fields.toReversed())).toBe(first);
    expect(await digest(...data, ['id', ID])).toBe(first);
  });

  it.each(BOTH)('AC-8 %s: an id has one writing, in lower case', async (_, data) => {
    expect(await read(['id', ID], ...data)).toMatchObject({ callId: ID });
    for (const id of [ID.toUpperCase(), `${ID.slice(0, -1)}A`, ` ${ID}`, `{${ID}}`]) {
      expect(await read(['id', id], ...data)).toBe('invalid');
    }
  });

  it('AC-8 a body that is not multipart is refused unread', async () => {
    for (const contentType of ['application/json', 'application/x-www-form-urlencoded', 'text/x']) {
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: 'form=text&name=jam',
      });
      expect(await readPersonalEmojiPress(request)).toBe('invalid');
      expect(request.bodyUsed).toBe(false);
    }
  });
});

describe('the address of a personal picture (AGE-2098, FR-14)', () => {
  const own = personalPicturePath('a'.repeat(43));

  it('INV-1 is recognised in any writing, and taken out alone', () => {
    for (const address of [own, own.toUpperCase(), `https://clickmoji.example${own}?x=1`]) {
      expect(isPersonalPicturePath(address)).toBe(true);
      expect(withoutPersonalPicture(address)).toBeNull();
      expect(namesPersonalPicture(null, { es: address })).toBe(true);
      expect(namesPersonalPicture(address, null)).toBe(true);
    }
    for (const address of ['https://utfs.io/f/personal-emoji.webp', '', null]) {
      expect(isPersonalPicturePath(address)).toBe(false);
      expect(withoutPersonalPicture(address)).toBe(address);
      expect(namesPersonalPicture(address, { es: 'https://utfs.io/f/x.webp' })).toBe(false);
    }
  });
});
