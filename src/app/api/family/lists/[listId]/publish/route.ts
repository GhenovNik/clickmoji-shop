import { FamilyError } from '@/lib/family/errors';
import { familyRoute, readBody } from '@/lib/family/http';
import { publishFamilyList } from '@/lib/family/lists';

/** The chosen buyer. A request without a body names none; an unreadable one is not taken for that. */
async function readAssignee(request: Request): Promise<string | null> {
  const empty = (await request.clone().text()) === '';
  const { assigneeId = null } = empty ? {} : await readBody(request);
  if (assigneeId !== null && typeof assigneeId !== 'string') {
    throw new FamilyError('INVALID_REQUEST');
  }
  return assigneeId;
}

// POST /api/family/lists/[listId]/publish - show the own draft to the family, for one buyer or all.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller) =>
    publishFamilyList(caller, (await params).listId, await readAssignee(request))
  );
}
