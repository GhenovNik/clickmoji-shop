import { requireUser } from '@/lib/auth-guards';
import { answerProductCreation, ownProduct } from '@/lib/services/product-creation-request';

export const maxDuration = 60;

// POST /api/products/smart-create - a private product of the person, or a shared one of an admin.
export async function POST(request: Request) {
  const guard = await requireUser();
  if (guard instanceof Response) return guard;
  return answerProductCreation(request, guard.session.user, ownProduct);
}
