import { familyRoute } from '@/lib/family/http';
import { buyFamilyListAgain } from '@/lib/family/lists';

// POST /api/family/lists/[listId]/again - a new draft with the items of a completed list.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller) => ({
    id: await buyFamilyListAgain(caller, (await params).listId),
  }));
}
