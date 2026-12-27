import { answerOwnProductDelete, answerOwnProductEdit } from '@/lib/services/own-product-requests';

type Context = { params: Promise<{ productId: string }> };

export async function PATCH(request: Request, { params }: Context) {
  return answerOwnProductEdit(request, await params);
}

export async function DELETE(request: Request, { params }: Context) {
  return answerOwnProductDelete(request, await params);
}
