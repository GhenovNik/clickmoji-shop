import { adminOwnerRefusal } from '@/lib/admin-owner';
import { forgetPersonalPictures } from '@/lib/personal-picture-rows';
import { familyTransaction, lockPeople, membershipOf } from '@/lib/family/access';

/**
 * Removes the account of a registration whose first mail was not sent. While that mail was on its
 * way the person may have asked for a second one, confirmed the address and started to use the
 * account, so the row is locked and judged again: only an account that is still unconfirmed and
 * without a family goes, together with its token. Otherwise both stay. The owner always stays.
 */
export async function undoRegistration(userId: string): Promise<'removed' | 'kept'> {
  if (adminOwnerRefusal(userId) === null) return 'kept';
  return familyTransaction(async (tx) => {
    await lockPeople(tx, [userId]);
    // A new statement after the wait for the row.
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { email: true, emailVerified: true },
    });
    if (!user || user.emailVerified || (await membershipOf(tx, userId))) return 'kept';
    await tx.emailVerificationToken.deleteMany({ where: { email: user.email } });
    await forgetPersonalPictures(tx, [userId]);
    await tx.user.delete({ where: { id: userId } });
    return 'removed';
  });
}
