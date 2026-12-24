import { familyRoute, readBody } from '@/lib/family/http';
import { leaveFamily } from '@/lib/family/membership';

// POST /api/family/leave - without `consent` the answer is 409 with what would be lost.
export async function POST(request: Request) {
  return familyRoute(request, async (caller) => {
    await leaveFamily(caller, (await readBody(request)).consent);
  });
}
