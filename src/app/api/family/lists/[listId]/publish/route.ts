import { familyRoute } from '@/lib/family/http';
import { publishFamilyList } from '@/lib/family/lists';

// POST /api/family/lists/[listId]/publish - show the own draft to the family.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller) => publishFamilyList(caller, (await params).listId));
}
