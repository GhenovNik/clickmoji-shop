import { familyRoute, readBody } from '@/lib/family/http';
import { removeMember } from '@/lib/family/membership';

// DELETE /api/family/members/[userId] - the organizer removes another member. Without `consent` the
// answer is 409 with what would be lost.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ userId: string }> }
) {
  return familyRoute(request, async (caller) => {
    const { consent } = await readBody(request);
    await removeMember(caller, (await params).userId, consent);
  });
}
