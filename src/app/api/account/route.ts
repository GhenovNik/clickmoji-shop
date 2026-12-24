import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth-guards';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import {
  ACCOUNT_DELETE_PHRASES,
  changeAccountName,
  deleteAccount,
  getAccountProfile,
} from '@/lib/account';
import { ACCOUNT_NAME_MESSAGE_VALUES, parseAccountName } from '@/lib/validation/account-name';

export async function GET(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;

    const profile = await getAccountProfile(guard.session.user.id);
    if (!profile) {
      return NextResponse.json(
        { error: t('api.errors.unauthorized'), code: 'UNAUTHORIZED' },
        { status: 401 }
      );
    }

    return NextResponse.json(
      { user: profile },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    console.error('Error fetching account:', error);
    return NextResponse.json(
      { error: t('api.account.fetchFailed'), code: 'FETCH_FAILED' },
      { status: 500 }
    );
  }
}

// Changes the caller's own profile. The account comes from the session alone: only `name` is read
// from the body, so an id, an email or a role in it has no effect.
export async function PATCH(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  const guestRefusal = () =>
    NextResponse.json(
      { error: t('api.account.guestProfileForbidden'), code: 'GUEST_PROFILE' },
      { status: 403 }
    );
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    if (guard.session.user.isGuest) return guestRefusal();
    const userId = guard.session.user.id;

    const rateLimit = await checkRateLimit({
      key: `account:profile:${userId}`,
      limit: 20,
      windowMs: 15 * 60 * 1000,
    });
    if (!rateLimit.allowed) {
      return rateLimitResponse(rateLimit.resetAt, locale);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    // An absent `name` is a request that asks for nothing; null asks for an empty name.
    const value =
      typeof body === 'object' && body !== null && Object.hasOwn(body, 'name')
        ? (body as { name: unknown }).name
        : undefined;
    if (typeof value !== 'string' && value !== null) {
      return NextResponse.json(
        { error: t('api.errors.invalidRequest'), code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }

    const parsed = parseAccountName(value);
    if ('issue' in parsed) {
      return NextResponse.json(
        {
          error: t(`account.edit.nameIssue.${parsed.issue}`, ACCOUNT_NAME_MESSAGE_VALUES),
          code: 'NAME_INVALID',
          issue: parsed.issue,
        },
        { status: 400 }
      );
    }

    const result = await changeAccountName({ userId, name: parsed.name });
    switch (result.status) {
      case 'updated':
        return NextResponse.json(
          { user: { name: parsed.name } },
          { headers: { 'Cache-Control': 'private, no-store' } }
        );
      case 'not_found':
        return NextResponse.json(
          { error: t('api.errors.unauthorized'), code: 'UNAUTHORIZED' },
          { status: 401 }
        );
      case 'guest_account':
        return guestRefusal();
    }
  } catch (error) {
    console.error('Error updating account profile:', error);
    return NextResponse.json(
      { error: t('api.account.profileUpdateFailed'), code: 'PROFILE_UPDATE_FAILED' },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const userId = guard.session.user.id;

    const rateLimit = await checkRateLimit({
      key: `account:delete:${userId}`,
      limit: 5,
      windowMs: 15 * 60 * 1000,
    });
    if (!rateLimit.allowed) {
      return rateLimitResponse(rateLimit.resetAt, locale);
    }

    let body: { password?: unknown; confirmation?: unknown };
    try {
      body = (await request.json()) as { password?: unknown; confirmation?: unknown };
    } catch {
      return NextResponse.json(
        { error: t('api.errors.invalidRequest'), code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }

    const password = typeof body?.password === 'string' ? body.password : undefined;
    const confirmation = typeof body?.confirmation === 'string' ? body.confirmation : undefined;

    const result = await deleteAccount({ userId, password, confirmation });

    switch (result.status) {
      case 'deleted':
        return NextResponse.json({ success: true, message: t('api.account.deleted') });
      case 'not_found':
        return NextResponse.json(
          { error: t('api.errors.unauthorized'), code: 'UNAUTHORIZED' },
          { status: 401 }
        );
      case 'password_required':
        return NextResponse.json(
          { error: t('api.account.passwordRequiredToDelete'), code: 'PASSWORD_REQUIRED' },
          { status: 400 }
        );
      case 'incorrect_password':
        return NextResponse.json(
          { error: t('api.account.incorrectCurrentPassword'), code: 'INCORRECT_PASSWORD' },
          { status: 400 }
        );
      case 'confirmation_required':
        return NextResponse.json(
          {
            error: t('api.account.deleteConfirmationRequired', {
              word: ACCOUNT_DELETE_PHRASES[locale],
            }),
            code: 'CONFIRMATION_REQUIRED',
          },
          { status: 400 }
        );
      case 'guest_account':
        return NextResponse.json(
          { error: t('api.account.guestDeleteForbidden'), code: 'GUEST_ACCOUNT' },
          { status: 403 }
        );
      case 'last_admin':
        return NextResponse.json(
          { error: t('api.account.lastAdminDeleteForbidden'), code: 'LAST_ADMIN' },
          { status: 409 }
        );
      case 'concurrent_change':
        return NextResponse.json(
          { error: t('api.account.passwordChangedConcurrently'), code: 'CONCURRENT_CHANGE' },
          { status: 409 }
        );
    }
  } catch (error) {
    console.error('Error deleting account:', error);
    return NextResponse.json(
      { error: t('api.account.deleteFailed'), code: 'DELETE_FAILED' },
      { status: 500 }
    );
  }
}
