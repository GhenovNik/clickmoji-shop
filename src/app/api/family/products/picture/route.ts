import { familyRoute } from '@/lib/family/http';
import { familyPictureTarget } from '@/lib/family/products';
import { changePendingEmoji } from '@/lib/services/pending-emoji-request';

export const maxDuration = 60;

const change = (request: Request, action: 'generate' | 'save') =>
  familyRoute(request, async (caller, user) =>
    changePendingEmoji(request, user, action, await familyPictureTarget(caller))
  );

// POST, PUT /api/family/products/picture - make and save the picture of a family product, by its
// creator. The body is that of /api/admin/products/pending-emoji.
export async function POST(request: Request) {
  return change(request, 'generate');
}

export async function PUT(request: Request) {
  return change(request, 'save');
}
