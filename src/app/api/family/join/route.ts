import { familyRoute, readBody } from '@/lib/family/http';
import { joinFamily, readFamily } from '@/lib/family/membership';

// POST /api/family/join - accept an invitation. Only this request uses it up; no page view does.
export async function POST(request: Request) {
  return familyRoute(request, async ({ userId }) => {
    await joinFamily(userId, (await readBody(request)).token);
    return { family: await readFamily(userId) };
  });
}
