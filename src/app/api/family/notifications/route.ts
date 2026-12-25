import { FamilyError } from '@/lib/family/errors';
import { familyRoute } from '@/lib/family/http';
import { readFamilyNotifications } from '@/lib/family/notifications';

// GET /api/family/notifications - the own ones: published and completed lists of the family.
export async function GET(request: Request) {
  return familyRoute(request, async (caller) => {
    const notices = await readFamilyNotifications(caller);
    if (!notices) throw new FamilyError('FAMILY_NOT_FOUND');
    return notices;
  });
}
