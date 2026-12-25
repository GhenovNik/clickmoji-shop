import { FamilyError } from '@/lib/family/errors';
import { familyRoute, readBody } from '@/lib/family/http';
import { parseFamilyNote, removeFamilyItem, updateFamilyItem } from '@/lib/family/lists';

type Context = { params: Promise<{ listId: string; itemId: string }> };

// PUT /api/family/lists/[listId]/items/[itemId] - mark, unmark or change the note.
export async function PUT(request: Request, { params }: Context) {
  return familyRoute(request, async (caller) => {
    const { isPurchased, note } = await readBody(request);
    const parsed = note === undefined ? {} : parseFamilyNote(note);
    if (!parsed || (isPurchased !== undefined && typeof isPurchased !== 'boolean')) {
      throw new FamilyError('INVALID_REQUEST');
    }
    if (isPurchased === undefined && note === undefined) throw new FamilyError('INVALID_REQUEST');
    const { listId, itemId } = await params;
    await updateFamilyItem(caller, listId, itemId, { isPurchased, ...parsed });
  });
}

// DELETE /api/family/lists/[listId]/items/[itemId] - take a product off the list.
export async function DELETE(request: Request, { params }: Context) {
  return familyRoute(request, async (caller) => {
    const { listId, itemId } = await params;
    await removeFamilyItem(caller, listId, itemId);
  });
}
