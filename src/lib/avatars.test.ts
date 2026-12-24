// @vitest-environment node
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AVATAR_KEYS,
  avatarPath,
  currentAvatar,
  derivedAvatar,
  isAvatarKey,
  pictureForNewUser,
} from './avatars';

const paths = AVATAR_KEYS.map(avatarPath);
const folder = path.join(process.cwd(), 'public/avatars');

afterEach(() => vi.restoreAllMocks());

describe('the character of an account without a picture', () => {
  it('is fixed for each id: a change here changes what people already see', () => {
    expect(
      ['u1', 'u2', 'cm4y8zq0k0000abcd1234efgh', 'cm4y8zq0k0000abcd1234efgi'].map(derivedAvatar)
    ).toMatchInlineSnapshot(`
      [
        "milk",
        "avocado",
        "carrot",
        "grapes",
      ]
    `);
  });

  it('gives every character to some of the accounts', () => {
    const ids = Array.from({ length: 1200 }, (_, index) => `cm4y8zq0k0000abcd1234${index}`);
    const counts = new Map<string, number>();
    ids.map(derivedAvatar).forEach((key) => counts.set(key, (counts.get(key) ?? 0) + 1));
    expect([...counts.keys()].sort()).toEqual([...AVATAR_KEYS].sort());
    expect(Math.min(...counts.values())).toBeGreaterThan(50);
  });
});

describe('the picture of a new user', () => {
  it('is any of the twelve characters', () => {
    const random = vi.spyOn(Math, 'random');
    const given = paths.map((_, index) => {
      random.mockReturnValue((index + 0.5) / 12);
      return pictureForNewUser();
    });
    expect(given).toEqual(paths);
    random.mockReturnValue(1 - Number.EPSILON);
    expect(pictureForNewUser(null)).toBe('/avatars/toast.webp');
  });

  it('is the supplied one when there is one', () => {
    expect(pictureForNewUser('https://lh3.example/a.png')).toBe('https://lh3.example/a.png');
    expect(paths).toContain(pictureForNewUser(''));
  });
});

it('knows a character from its stored path only', () => {
  expect(currentAvatar('u1', '/avatars/egg.webp')).toBe('egg');
  expect(currentAvatar('u1', 'https://lh3.example/avatars/egg.webp')).toBeNull();
  expect(currentAvatar('u1', '/avatars/pear.webp')).toBeNull();
  for (const empty of [null, undefined, '', ' '])
    expect(currentAvatar('u1', empty)).toBe(derivedAvatar('u1'));
});

it.each([null, undefined, 1, '', 'Egg', 'pear', '/avatars/egg.webp', ['egg'], 'constructor'])(
  'does not take %j for a character',
  (value) => expect(isAvatarKey(value)).toBe(false)
);

describe('the twelve pictures', () => {
  it('are exactly the files of the folder', () => {
    expect(readdirSync(folder).sort()).toEqual(AVATAR_KEYS.map((key) => `${key}.webp`).sort());
  });

  it.each(AVATAR_KEYS)('%s is small, square and whole inside the circle', async (key) => {
    const file = path.join(folder, `${key}.webp`);
    expect(statSync(file).size).toBeLessThan(12 * 1024);
    const { data, info } = await sharp(file)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([320, 320]);
    // Everything outside the circle, and the last pixels inside it, is the plain background: the
    // circle of the avatar cuts nothing off, and nothing of a neighbour is there.
    let farthest = 0;
    for (let index = 0; index < 320 * 320; index += 1) {
      const distance = Math.hypot((index % 320) - 159.5, Math.floor(index / 320) - 159.5);
      if (distance < 157) continue;
      const pixel = data.subarray(index * 3, index * 3 + 3);
      farthest = Math.max(farthest, ...[254, 250, 244].map((c, i) => Math.abs(pixel[i] - c)));
    }
    expect(farthest).toBeLessThanOrEqual(3);
  });
});
