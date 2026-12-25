import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { photoPath } from '@/lib/avatars';
import { familyListsEnabled } from '@/lib/family/switch';
import { prisma } from '@/lib/prisma';

// The rule of an own photo (AGE-2111): a user has at most one row in `user_avatar_photos`, and
// `User.image` has the token of that row or is a picture that is not a photo. Every change of the
// two therefore runs in one transaction that writes the `users` row first. That write takes the lock
// of the row, so an upload, a choice and a deletion of the same account run one after the other, and
// all of them take `users` before the photo.
const OPTIONS = { isolationLevel: 'ReadCommitted' } as const;

/** 256 random bits: nothing of the person or of the picture is in it. */
const newToken = () => randomBytes(32).toString('base64url');

/** Stores a prepared picture in the place of the previous one. Null: not an account, or gone. */
export async function saveAvatarPhoto(
  userId: string,
  bytes: Uint8Array<ArrayBuffer>
): Promise<string | null> {
  const token = newToken();
  const image = photoPath(token);
  return prisma.$transaction(async (tx) => {
    // The guest condition is part of the write, so a row cannot change its kind in between.
    const user = await tx.user.updateMany({
      where: { id: userId, isGuest: false },
      data: { image },
    });
    if (user.count === 0) return null;
    await tx.userAvatarPhoto.upsert({
      where: { userId },
      create: { userId, token, bytes },
      update: { token, bytes },
    });
    return image;
  }, OPTIONS);
}

/** Changes a user to a picture that is not a photo and removes the photo. Returns the changed rows. */
export async function replaceImage(
  where: Prisma.UserWhereInput & { id: string },
  data: Prisma.UserUpdateManyMutationInput & { image: string | null }
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({ where, data });
    if (count > 0) await tx.userAvatarPhoto.deleteMany({ where: { userId: where.id } });
    return count;
  }, OPTIONS);
}

/**
 * The photo with this token, if it is the picture of its owner now and the viewer may see it: the
 * owner, and while the family lists are on (AGE-2097) everybody who is in the same family now. All
 * of it is one statement, so a person who leaves while it waits gets nothing. A row that lost its
 * reference, for example while an older version ran, is not shown.
 */
export async function readAvatarPhoto(viewerId: string, token: string) {
  const isShown = { isGuest: false, image: photoPath(token) };
  const own = { userId: viewerId, user: isShown };
  const viewer = { userId: viewerId, user: { isGuest: false } };
  const ofFamily = {
    user: { ...isShown, familyMembership: { family: { members: { some: viewer } } } },
  };
  const photo = await prisma.userAvatarPhoto.findFirst({
    where: { token, ...(familyListsEnabled() ? { OR: [own, ofFamily] } : own) },
    select: { bytes: true },
  });
  return photo?.bytes ?? null;
}
