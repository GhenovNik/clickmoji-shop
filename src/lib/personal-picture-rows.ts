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
