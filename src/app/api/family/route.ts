import { familyRoute, readBody } from '@/lib/family/http';
import { FamilyError } from '@/lib/family/errors';
import { createFamily, parseFamilyName, readFamily } from '@/lib/family/membership';

// GET /api/family - the family of the caller with its members, or null.
export async function GET(request: Request) {
  return familyRoute(request, async ({ userId }) => ({ family: await readFamily(userId) }));
}

// POST /api/family - start a family.
export async function POST(request: Request) {
  return familyRoute(request, async ({ userId }) => {
    const name = parseFamilyName((await readBody(request)).name);
    if (!name) throw new FamilyError('INVALID_REQUEST');
    await createFamily(userId, name);
    return { family: await readFamily(userId) };
  });
}
