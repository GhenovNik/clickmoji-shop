// The twelve characters a person can have as an avatar (AGE-2111). The pictures are
// public/avatars/<key>.webp and `User.image` holds the path of one, or the address of a picture
// that Google supplied. The browser names a character by its key; only the server builds the path.
//
// An account without a picture gets a character from its id, so the order and the number of the
// keys must not change: otherwise these people would see another character.
export const AVATAR_KEYS = [
  'apple',
  'cheese',
  'avocado',
  'milk',
  'orange',
  'grapes',
  'carrot',
  'croissant',
  'strawberry',
  'broccoli',
  'egg',
  'toast',
] as const;
export type AvatarKey = (typeof AVATAR_KEYS)[number];

export function isAvatarKey(value: unknown): value is AvatarKey {
  return AVATAR_KEYS.some((key) => key === value);
}

export function avatarPath(key: AvatarKey): string {
  return `/avatars/${key}.webp`;
}

/** The character of an account that has no picture: always the same one, and never stored. */
export function derivedAvatar(userId: string): AvatarKey {
  // FNV-1a: ids that differ only at the end must not all get neighbours of the same character.
  let hash = 0x811c9dc5;
  for (const character of userId) {
    hash = Math.imul(hash ^ character.codePointAt(0)!, 0x01000193) >>> 0;
  }
  return AVATAR_KEYS[hash % AVATAR_KEYS.length];
}

/** The character a person has now; null when the stored picture is not one of ours. */
export function currentAvatar(userId: string, image: string | null | undefined): AvatarKey | null {
  if (!image?.trim()) return derivedAvatar(userId);
  return AVATAR_KEYS.find((key) => avatarPath(key) === image) ?? null;
}

/**
 * The `image` of a row that is being created: the supplied picture, or a random character. Only for
 * the creation of a user; an existing row keeps what it has.
 */
export function pictureForNewUser(supplied?: string | null): string {
  return supplied || avatarPath(AVATAR_KEYS[Math.floor(Math.random() * AVATAR_KEYS.length)]);
}
