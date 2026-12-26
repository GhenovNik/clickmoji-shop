// The address of a personal picture (AGE-2098). It is the picture of one private product, and only its
// owner may read it or see the address; the bytes and the rules are in src/lib/personal-emoji.ts.

const PREFIX = '/api/personal-emoji/';

/** The one stored form: the backup compares it letter by letter. */
export const personalPicturePath = (token: string) => PREFIX + token;

/** Also an address on another host or with something after the token: nothing with the path gets out. */
export function isPersonalPicturePath(address: unknown): address is string {
  return typeof address === 'string' && address.toLowerCase().includes(PREFIX);
}

/**
 * Whether the pictures of a product that an administrator sends have such an address. Only a save of a
 * draft writes one, together with the row of the picture.
 */
export const namesPersonalPicture = (imageUrl: unknown, localizedImages: unknown) =>
  isPersonalPicturePath(imageUrl) ||
  (!!localizedImages &&
    typeof localizedImages === 'object' &&
    Object.values(localizedImages).some(isPersonalPicturePath));

/** The address as anybody but the owner may see it, the download of the own data included. */
export const withoutPersonalPicture = (address: string | null) =>
  isPersonalPicturePath(address) ? null : address;
