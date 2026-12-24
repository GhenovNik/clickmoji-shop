import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth-guards';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { saveAvatarPhoto } from '@/lib/avatar-photo';
import { PHOTO_BODY_MAX_BYTES, type PhotoIssue } from '@/lib/avatar-photo-format';
import { normalizePhoto } from '@/lib/avatar-photo-image';
import { readBodyWithinLimit } from '@/lib/bounded-body';

const STATUS = {
  PHOTO_TYPE: 415,
  PHOTO_ANIMATED: 415,
  PHOTO_FILE_TOO_LARGE: 413,
  PHOTO_TOO_LARGE: 413,
  PHOTO_DIMENSIONS: 422,
  PHOTO_UNREADABLE: 422,
} as const satisfies Record<PhotoIssue, number>;

// Replaces the own photo of the caller. The body is the picture itself, so there is no field that
// could name another account; the owner is always the account of the session. Each check stands
// before the more expensive one after it, and nothing is written until all of them have passed.
export async function PUT(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  const refusal = (issue: PhotoIssue) =>
    NextResponse.json(
      { error: t(`account.avatar.photoIssue.${issue}`), code: issue },
      { status: STATUS[issue] }
    );
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { id: userId, isGuest } = guard.session.user;
    if (isGuest) {
      return NextResponse.json(
        { error: t('api.account.guestProfileForbidden'), code: 'GUEST_PROFILE' },
        { status: 403 }
      );
    }

    const rateLimit = await checkRateLimit({
      key: `account:photo:${userId}`,
      limit: 20,
      windowMs: 15 * 60 * 1000,
    });
    if (!rateLimit.allowed) return rateLimitResponse(rateLimit.resetAt, locale);

    const body = await readBodyWithinLimit(request, PHOTO_BODY_MAX_BYTES);
    if (!body) return refusal('PHOTO_TOO_LARGE');
    const photo = await normalizePhoto(body);
    if ('issue' in photo) return refusal(photo.issue);

    const image = await saveAvatarPhoto(userId, photo.bytes);
    if (!image) {
      return NextResponse.json(
        { error: t('api.errors.unauthorized'), code: 'UNAUTHORIZED' },
        { status: 401 }
      );
    }
    return NextResponse.json(
      { user: { image } },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    // The text of a database error can quote the refused row, with the token and the picture.
    console.error('Error saving avatar photo:', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      code: (error as { code?: unknown } | null)?.code,
    });
    return NextResponse.json(
      { error: t('account.avatar.photoSaveFailed'), code: 'PHOTO_SAVE_FAILED' },
      { status: 500 }
    );
  }
}
