import { answerVariantDelete, answerVariantSave } from '@/lib/services/own-variant-requests';

export const maxDuration = 60;

type Context = { params: Promise<{ productId: string; variantId: string }> };

// PATCH /api/products/[productId]/variants/[variantId] - rename an own variant.
export async function PATCH(request: Request, { params }: Context): Promise<Response> {
  return answerVariantSave(request, await params);
}

// DELETE /api/products/[productId]/variants/[variantId] - delete an own variant.
export async function DELETE(request: Request, { params }: Context): Promise<Response> {
  return answerVariantDelete(request, await params);
}
