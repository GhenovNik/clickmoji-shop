import type { Prisma } from '@prisma/client';
import { personalPicturePath } from '@/lib/personal-picture-path';

// What the changes of accounts and products do for the personal pictures (AGE-2098); the rule of the
// two rows is in src/lib/personal-emoji.ts. Apart from it, so that these places load no picture code.

/**
 * Before accounts go, in the same transaction and after their `users` rows are locked: whatever private
 * products stay for the rows of others lose the address, because the picture goes with its owner.
 */
export async function forgetPersonalPictures(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  userIds: string[]
): Promise<void> {
  await tx.$executeRaw`
    UPDATE products SET "imageUrl" = NULL
    WHERE "createdById" = ANY(${userIds}::text[])
      AND strpos("imageUrl", ${personalPicturePath('')}) > 0`;
}

/**
 * Before a change of a product: its owner is locked first, as in a save, in a replacement of its
 * picture and in a deletion of the account. Every product with an owner, not only one with a personal
 * picture: a picture can be put on it after this look (AGE-2090, FR-20).
 */
export async function lockOwnerOfPersonalPicture(
  tx: Prisma.TransactionClient,
  productId: string
): Promise<void> {
  const product = await tx.product.findUnique({
    where: { id: productId, familyId: null },
    select: { createdById: true },
  });
  if (!product?.createdById) return;
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${product.createdById} FOR KEY SHARE`;
}
