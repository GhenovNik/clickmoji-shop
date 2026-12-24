import { FamilyError } from '@/lib/family/errors';
import { familyRoute } from '@/lib/family/http';
import { deleteFamilyList, readFamilyList } from '@/lib/family/lists';

// GET /api/family/lists/[listId] - one list with its items and buyers.
export async function GET(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller) => {
    const list = await readFamilyList(caller, (await params).listId);
    if (!list) throw new FamilyError('FAMILY_NOT_FOUND');
    return { list };
  });
}

// DELETE /api/family/lists/[listId] - a draft by its author, any other list also by the organizer.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ listId: string }> }
) {
  return familyRoute(request, async (caller) => deleteFamilyList(caller, (await params).listId));
}
