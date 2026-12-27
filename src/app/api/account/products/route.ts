import { answerOwnProducts } from '@/lib/services/own-product-requests';

export async function GET(request: Request) {
  return answerOwnProducts(request);
}
