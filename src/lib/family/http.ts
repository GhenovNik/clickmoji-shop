import { NextResponse } from 'next/server';
import type { Messages } from '@/i18n/messages';
import { requireUser } from '@/lib/auth-guards';
import { getRequestLocale, getServerTranslator } from '@/lib/auth-security';
import type { FamilyCaller } from './access';
import {
  FAMILY_ERROR_STATUS,
  FamilyConsentError,
  FamilyError,
  type FamilyErrorCode,
} from './errors';
import { familyListsEnabled } from './switch';

export const MEMBERSHIP_HEADER = 'x-family-membership';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

const ERROR_TEXT = {
  FAMILY_OFF: 'off',
  GUEST_ACCOUNT: 'guest',
  FAMILY_NOT_FOUND: 'notFound',
  ORGANIZER_ONLY: 'organizerOnly',
  LIST_DELETE_FORBIDDEN: 'deleteForbidden',
  ALREADY_MEMBER: 'alreadyMember',
  INVITATION_INVALID: 'invitationInvalid',
  CONSENT_REQUIRED: 'consentRequired',
  LIST_EMPTY: 'listEmpty',
  LIST_DRAFT: 'listDraft',
  LIST_COMPLETED: 'listCompleted',
  LIST_NOT_COMPLETED: 'listNotCompleted',
  PRODUCT_NOT_FOUND: 'productNotFound',
  VARIANT_MISMATCH: 'variantMismatch',
  INVALID_REQUEST: 'invalid',
  FAMILY_FAILED: 'failed',
} as const satisfies Record<FamilyErrorCode, keyof Messages['family']['errors']>;

/** The typed answer to a refusal. A consent refusal also carries what would be lost now. */
export function familyErrorResponse(request: Request, error: FamilyError) {
  const t = getServerTranslator(getRequestLocale(request));
  return NextResponse.json(
    {
      error: t(`family.errors.${ERROR_TEXT[error.code]}`),
      code: error.code,
      ...(error instanceof FamilyConsentError && {
        consequences: error.consequences,
        consent: error.consent,
      }),
    },
    { status: FAMILY_ERROR_STATUS[error.code], headers: NO_STORE }
  );
}

/**
 * The entrance of every family route. The switch comes first: while it is off nothing is read, not
 * even the session. The person comes from the session alone; the header can only narrow the request
 * to the membership the page was opened with.
 */
export async function familyRoute(
  request: Request,
  run: (caller: FamilyCaller) => Promise<unknown>
): Promise<Response> {
  try {
    if (!familyListsEnabled()) throw new FamilyError('FAMILY_OFF');
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    if (guard.session.user.isGuest) throw new FamilyError('GUEST_ACCOUNT');
    const result = await run({
      userId: guard.session.user.id,
      membership: request.headers.get(MEMBERSHIP_HEADER),
    });
    return NextResponse.json(result ?? { success: true }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof FamilyError) return familyErrorResponse(request, error);
    console.error('Family request failed:', error);
    return familyErrorResponse(request, new FamilyError('FAMILY_FAILED'));
  }
}

/** The JSON object of a request; anything else is refused before the first query. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    // Not JSON: refused below.
  }
  throw new FamilyError('INVALID_REQUEST');
}
