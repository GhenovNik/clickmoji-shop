import type { Prisma } from '@prisma/client';

// Category positions are unique, and PostgreSQL checks that index after every single row, in
// whatever physical order it visits them. Every intermediate state must therefore be free of
// repeats as well. Call these inside the transaction that also writes the category itself.

/**
 * Serializes order changes until the transaction ends. Readers of the catalog are not blocked.
 * Take it before reading any position: a read made earlier may already be out of date.
 */
export async function lockCategoryOrder(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE`;
}

/** Moves the category at `order`, if any, and every later one up by one. */
export async function freeCategoryPosition(tx: Prisma.TransactionClient, order: number) {
  if (!(await tx.category.findFirst({ where: { order } }))) return;

  const { _min, _max } = await tx.category.aggregate({
    _min: { order: true },
    _max: { order: true },
  });
  const lowest = _min.order!;
  // First below every stored position, which is free whatever the row order, then back one higher.
  const distance = _max.order! - lowest + 1;
  await tx.category.updateMany({
    where: { order: { gte: order } },
    data: { order: { decrement: distance } },
  });
  await tx.category.updateMany({
    where: { order: { lt: lowest } },
    data: { order: { increment: distance + 1 } },
  });
}

/** Moves a category to `order`; the category that holds it takes the old position. */
export async function swapCategoryPosition(
  tx: Prisma.TransactionClient,
  categoryId: string,
  order: number
) {
  const current = await tx.category.findUnique({ where: { id: categoryId } });
  if (!current || current.order === order) return;
  const occupant = await tx.category.findFirst({ where: { order, id: { not: categoryId } } });
  if (!occupant) return;

  const taken = new Set(
    (await tx.category.findMany({ select: { order: true } })).map((category) => category.order)
  );
  let temporary = -1;
  while (taken.has(temporary)) temporary -= 1;

  await tx.category.update({ where: { id: categoryId }, data: { order: temporary } });
  await tx.category.update({ where: { id: occupant.id }, data: { order: current.order } });
  // The caller's own update of the category puts it on `order`, which is free now.
}
