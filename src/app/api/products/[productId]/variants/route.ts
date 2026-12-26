import { answerVariantSave } from '@/lib/services/own-variant-requests';

export const maxDuration = 60;

// POST /api/products/[productId]/variants - an own variant of a product the person sees.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ productId: string }> }
): Promise<Response> {
  const { productId } = await params;
  // Only the product: an id of a variant is what makes a save a rename.
  return answerVariantSave(request, { productId });
}
