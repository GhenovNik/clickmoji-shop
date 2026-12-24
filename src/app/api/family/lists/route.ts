import { FamilyError } from '@/lib/family/errors';
import { familyRoute, readBody } from '@/lib/family/http';
import { createFamilyList, readFamilyLists } from '@/lib/family/lists';
import { isStorableText } from '@/lib/family/text';
import { checkListName } from '@/lib/list-name';

// GET /api/family/lists - published and completed lists of the family and the own drafts.
export async function GET(request: Request) {
  return familyRoute(request, async (caller) => {
    const lists = await readFamilyLists(caller);
    if (!lists) throw new FamilyError('FAMILY_NOT_FOUND');
    return { lists };
  });
}

// POST /api/family/lists - a new draft.
export async function POST(request: Request) {
  return familyRoute(request, async (caller) => {
    const checked = checkListName((await readBody(request)).name);
    if ('issue' in checked || !isStorableText(checked.name)) {
      throw new FamilyError('INVALID_REQUEST');
    }
    return { id: await createFamilyList(caller, checked.name) };
  });
}
