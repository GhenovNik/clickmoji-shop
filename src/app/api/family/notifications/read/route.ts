import { FamilyError } from '@/lib/family/errors';
import { familyRoute, readBody } from '@/lib/family/http';
import {
  FAMILY_NOTIFICATIONS_SHOWN,
  markFamilyNotificationsRead,
} from '@/lib/family/notifications';
import { isStorableText } from '@/lib/family/text';

const isIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= FAMILY_NOTIFICATIONS_SHOWN &&
  value.every((id) => typeof id === 'string' && isStorableText(id));

// POST /api/family/notifications/read - the person has seen these of the own ones.
export async function POST(request: Request) {
  return familyRoute(request, async (caller) => {
    const { ids } = await readBody(request);
    if (!isIds(ids)) throw new FamilyError('INVALID_REQUEST');
    await markFamilyNotificationsRead(caller, ids);
  });
}
