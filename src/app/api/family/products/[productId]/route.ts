import { familyRoute } from '@/lib/family/http';
import { deleteFamilyProduct } from '@/lib/family/products';

// DELETE /api/family/products/[productId] - any member deletes a product of the family.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ productId: string }> }
) {
  return familyRoute(request, async (caller) => {
    await deleteFamilyProduct(caller, (await params).productId);
  });
}
