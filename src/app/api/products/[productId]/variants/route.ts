import { answerVariantSave } from '@/lib/services/own-variant-requests';

export const maxDuration = 60;

// POST /api/products/[productId]/variants - an own variant of a product the person sees.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ productId: string }> }
): Promise<Response> {
  return answerVariantSave(request, params);
}
