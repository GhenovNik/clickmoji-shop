import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth-guards';
import { logFailure } from '@/lib/log-failure';
import { readPersonalPicture } from '@/lib/personal-emoji';

// No cache keeps the picture for the next person at the same browser, and no kept refusal tells that
// there was one.
const HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

const notFound = () => new NextResponse(null, { status: 404, headers: HEADERS });

// The picture for its owner only. Nobody, a guest, another person, an administrator, an expired, a
// replaced and an unknown token get the same answer, so an address does not tell whether it exists.
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response || guard.session.user.isGuest) return notFound();
    const { token } = await params;
    const bytes = await readPersonalPicture(guard.session.user.id, token);
    if (!bytes) return notFound();
    return new NextResponse(bytes, { headers: { ...HEADERS, 'Content-Type': 'image/webp' } });
  } catch (error) {
    // A failed read is not a missing picture. The error itself can quote the token.
    logFailure('Error reading a personal picture:', error);
    return new NextResponse(null, { status: 500, headers: HEADERS });
  }
}
