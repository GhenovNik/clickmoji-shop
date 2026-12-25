import { getRequestLocale } from '@/lib/auth-security';
import { FamilyError } from '@/lib/family/errors';
import { familyRoute } from '@/lib/family/http';
import { membershipKey } from '@/lib/family/access';
import { requirePresentMembership } from '@/lib/family/membership';
import { isStorableText } from '@/lib/family/text';
import { isLocale } from '@/i18n/config';
import { searchProducts } from '@/lib/services/product-search';

// GET /api/family/search?q= - products a family list accepts: the shared catalogue and the products
// of the family. A private product of the caller is not offered either.
export async function GET(request: Request) {
  return familyRoute(request, async (caller) => {
    const params = new URL(request.url).searchParams;
    const term = params.get('q')?.trim() ?? '';
    const locale = params.get('locale');
    if (!isStorableText(term)) throw new FamilyError('INVALID_REQUEST');
    const membership = await requirePresentMembership(caller);
    const products = term
      ? await searchProducts({
          term,
          familyId: membership.familyId,
          locale: isLocale(locale) ? locale : getRequestLocale(request),
        })
      : [];
    // Also after the search: who left while it ran gets nothing, and who joined again another key.
    await requirePresentMembership({
      userId: caller.userId,
      membership: membershipKey(membership.familyId, membership.joinedAt),
    });
    return { products };
  });
}
