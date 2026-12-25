import { getRequestLocale } from '@/lib/auth-security';
import { FamilyError } from '@/lib/family/errors';
import { familyRoute } from '@/lib/family/http';
import { requirePresentMembership } from '@/lib/family/membership';
import { isStorableText } from '@/lib/family/text';
import { isLocale } from '@/i18n/config';
import { searchProducts } from '@/lib/services/product-search';

// GET /api/family/search?q= - products a family list accepts: the shared catalogue only, so the
// private products of the caller are not offered either.
export async function GET(request: Request) {
  return familyRoute(request, async (caller) => {
    const params = new URL(request.url).searchParams;
    const term = params.get('q')?.trim() ?? '';
    const locale = params.get('locale');
    if (!isStorableText(term)) throw new FamilyError('INVALID_REQUEST');
    const products = term
      ? await searchProducts({
          term,
          userId: null,
          locale: isLocale(locale) ? locale : getRequestLocale(request),
        })
      : [];
    await requirePresentMembership(caller);
    return { products };
  });
}
