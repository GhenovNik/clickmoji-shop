import { familyRoute } from '@/lib/family/http';
import { completeFamilyList } from '@/lib/family/lists';

// POST /api/family/lists/[listId]/complete - end the shopping; a repeated request changes nothing.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller) => completeFamilyList(caller, (await params).listId));
}
