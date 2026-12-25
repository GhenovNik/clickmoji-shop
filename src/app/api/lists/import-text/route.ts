import { NextResponse } from 'next/server';
import { CATEGORY_ID_PATTERN } from '@/lib/ai-input-validation';
import { markLocalizedApiError } from '@/lib/api-error-source';
import { requireUser } from '@/lib/auth-guards';
import { getRequestLocale, getServerTranslator } from '@/lib/auth-security';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { answerListImport } from '@/lib/services/import-list-request';
import { ownList } from '@/lib/services/import-target';

export const maxDuration = 60;

// Every error this handler returns (guard, body limits, rate limit, AI quota, its own checks) is
// marked, so the import window can tell them from a gateway's JSON error.
export async function POST(request: Request) {
  const t = getServerTranslator(getRequestLocale(request));
  const response = await answerListImport(
    request,
    async () => {
      const guard = await requireUser();
      return guard instanceof Response ? guard : guard.session.user;
    },
    (user, { listId: rawListId }) => {
      if (typeof rawListId !== 'string' || rawListId.trim().length === 0) {
        return NextResponse.json({ error: t('api.import.listIdRequired') }, { status: 400 });
      }
      const listId = rawListId.trim();
      if (!CATEGORY_ID_PATTERN.test(listId)) {
        return NextResponse.json({ error: t('api.import.invalidRequest') }, { status: 400 });
      }
      return ownList(user, listId, () =>
        recordFunnelEvent({
          type: 'ITEM_ADD',
          userId: user.id,
          guestId: getGuestIdFromRequest(request),
        })
      );
    }
  );
  return markLocalizedApiError(response);
}
