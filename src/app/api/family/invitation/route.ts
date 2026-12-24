import { familyRoute } from '@/lib/family/http';
import { createInvitation, revokeInvitation } from '@/lib/family/membership';

// POST /api/family/invitation - a new invitation of the organizer; the previous one stops working.
export async function POST(request: Request) {
  return familyRoute(request, (caller) => createInvitation(caller));
}

// DELETE /api/family/invitation - revoke the open invitation.
export async function DELETE(request: Request) {
  return familyRoute(request, (caller) => revokeInvitation(caller));
}
