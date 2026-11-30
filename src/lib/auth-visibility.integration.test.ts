// @vitest-environment node
// Set INTEGRATION_DATABASE_URL to a disposable, migrated PostgreSQL database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

const authMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_locale: unknown, key: string) => key }));
vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return { prisma: new PrismaClient({ adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL) }) };
});

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('database authorization and visibility', () => {
  const suffix = randomUUID();
  let db: PrismaClient;
  let categoryId: string;
  let ownerId: string;
  let otherId: string;
  let productId: string;

  beforeAll(async () => {
    ({ prisma: db } = await import('@/lib/prisma'));
    ownerId = (await db.user.create({ data: { email: `owner-${suffix}@example.invalid`, role: 'ADMIN' } })).id;
    otherId = (await db.user.create({ data: { email: `other-${suffix}@example.invalid` } })).id;
    categoryId = (await db.category.create({ data: { name: suffix, nameEn: suffix, emoji: '🧪', order: 999999 } })).id;
    productId = (await db.product.create({ data: { name: suffix, nameEn: suffix, emoji: '🧪', categoryId, isGlobal: false, createdById: ownerId } })).id;
  });

  afterAll(async () => {
    if (!db) return;
    if (productId) await db.product.deleteMany({ where: { id: productId } });
    if (categoryId) await db.category.deleteMany({ where: { id: categoryId } });
    await db.user.deleteMany({ where: { id: { in: [ownerId, otherId].filter(Boolean) } } });
    await db.$disconnect();
  });

  it('rejects a demoted and then deleted administrator', async () => {
    const { requireAdmin } = await import('./auth-guards');
    authMock.mockResolvedValue({ sessionIssuedAt: Math.floor(Date.now() / 1000) + 1, user: { id: otherId, role: 'ADMIN', isGuest: false } });
    expect((await requireAdmin() as Response).status).toBe(401);
    await db.user.delete({ where: { id: otherId } });
    expect((await requireAdmin() as Response).status).toBe(401);
  });

  it('excludes another user’s private product from the ordinary visibility lookup', async () => {
    const { visibleProductsWhere } = await import('./product-visibility');
    expect(await db.product.findFirst({ where: { AND: [{ id: productId }, visibleProductsWhere(otherId)] } })).toBeNull();
    expect(await db.product.findFirst({ where: { AND: [{ id: productId }, visibleProductsWhere(ownerId)] } })).not.toBeNull();
  });
});
