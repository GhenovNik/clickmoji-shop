import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth-guards';
import { readAvatarPhoto } from '@/lib/avatar-photo';
import { logFailure } from '@/lib/log-failure';

// The next person at the same browser must not get the photo from a cache, and must not learn from
// a kept refusal that there was one.
const HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

const notFound = () => new NextResponse(null, { status: 404, headers: HEADERS });

// The photo for its owner and, while the family lists are on, for a present member of the same
// family. Nobody, a guest, a stranger, a former member, an administrator, an old token and an
// unknown one get the same answer, so an address does not tell whether it exists.
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return notFound();
    const { token } = await params;
    const bytes = await readAvatarPhoto(guard.session.user.id, token);
    if (!bytes) return notFound();
    return new NextResponse(bytes, { headers: { ...HEADERS, 'Content-Type': 'image/webp' } });
  } catch (error) {
    // A failed read is not a missing photo. The error itself can quote the token.
    logFailure('Error reading avatar photo:', error);
    return new NextResponse(null, { status: 500, headers: HEADERS });
  }
}
