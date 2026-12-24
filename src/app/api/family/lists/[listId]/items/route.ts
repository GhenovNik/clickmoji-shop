import { FamilyError } from '@/lib/family/errors';
import { familyRoute, readBody } from '@/lib/family/http';
import {
  addFamilyItems,
  FAMILY_ITEMS_PER_BATCH,
  parseFamilyNote,
  type NewFamilyItem,
} from '@/lib/family/lists';

function parseItem(raw: unknown): NewFamilyItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const { productId, variantId = null, note = null } = raw as Record<string, unknown>;
  if (typeof productId !== 'string' || !productId) return null;
  if (variantId !== null && typeof variantId !== 'string') return null;
  const parsed = parseFamilyNote(note);
  return parsed ? { productId, variantId: variantId || null, note: parsed.note } : null;
}

// POST /api/family/lists/[listId]/items - add a batch of products, all of them or none.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller) => {
    const { items } = await readBody(request);
    const parsed = Array.isArray(items) ? items.map(parseItem) : [];
    if (parsed.length === 0 || parsed.length > FAMILY_ITEMS_PER_BATCH || parsed.includes(null)) {
      throw new FamilyError('INVALID_REQUEST');
    }
    const { listId } = await params;
    return { added: await addFamilyItems(caller, listId, parsed as NewFamilyItem[]) };
  });
}
