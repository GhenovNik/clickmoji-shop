import { familyRoute } from '@/lib/family/http';
import { familyProductTarget } from '@/lib/family/products';
import { answerProductCreation } from '@/lib/services/product-creation-request';

export const maxDuration = 60;

// POST /api/family/lists/[listId]/products - a new product of the family, by the steps and with the
// body of POST /api/products/smart-create. A refusal never makes a private or a shared product.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return familyRoute(request, async (caller, user) => {
    const { listId } = await params;
    return answerProductCreation(request, user, () => familyProductTarget(caller, listId));
  });
}
