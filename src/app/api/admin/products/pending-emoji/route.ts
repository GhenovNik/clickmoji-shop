import { NextResponse } from 'next/server';
import { requireAdmin, requireUser } from '@/lib/auth-guards';
import {
  findPendingEmojiProducts,
  pendingEmojiProviderAvailable,
  readEmojiPreviews,
  readPendingEmojiScope,
} from '@/lib/services/pending-emoji';
import {
  changePendingEmoji,
  ownPictures,
  pendingEmojiFailure,
} from '@/lib/services/pending-emoji-request';

export const maxDuration = 60;

export async function GET(request: Request) {
  const guard = await requireAdmin();
  if (guard instanceof Response) return guard;
  const userId = guard.session.user.id;
  const scope = new URL(request.url).searchParams.get('scope');
  try {
    const ids = scope === null ? undefined : await readPendingEmojiScope(scope, userId);
    if (ids === null) return pendingEmojiFailure(request, 'notFound', 404);
    const products = await findPendingEmojiProducts(userId, ids);
    return NextResponse.json(
      {
        products,
        available: pendingEmojiProviderAvailable(),
        previews: ids ? await readEmojiPreviews(products.map(({ id }) => id)) : {},
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch {
    return pendingEmojiFailure(request, 'unavailable', 503);
  }
}

// The queue (GET) stays with admins; the two steps serve the owner of a private product too.
async function change(request: Request, action: 'generate' | 'save') {
  const guard = await requireUser();
  if (guard instanceof Response) return guard;
  const { user } = guard.session;
  return changePendingEmoji(request, user, action, ownPictures(user));
}

export function POST(request: Request) {
  return change(request, 'generate');
}

export function PUT(request: Request) {
  return change(request, 'save');
}
