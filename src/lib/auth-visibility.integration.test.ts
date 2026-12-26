// @vitest-environment node
// Set INTEGRATION_DATABASE_URL to a disposable, migrated PostgreSQL database.
import { cleanUp } from '@/test/disposable-cleanup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

const authMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_locale: unknown, key: string) => key }));
vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)(
  'database authorization and visibility',
  () => {
    const suffix = randomUUID();
    let db: PrismaClient;
    let categoryId: string;
    let ownerId: string;
    let otherId: string;
    let productId: string;
    let adminId: string;

    beforeAll(async () => {
      ({ prisma: db } = await import('@/lib/prisma'));
      ownerId = (
        await db.user.create({ data: { email: `owner-${suffix}@example.invalid`, role: 'ADMIN' } })
      ).id;
      otherId = (await db.user.create({ data: { email: `other-${suffix}@example.invalid` } })).id;
      adminId = (
        await db.user.create({ data: { email: `admin-${suffix}@example.invalid`, role: 'ADMIN' } })
      ).id;
      categoryId = (
        await db.category.create({
          data: { name: suffix, nameEn: suffix, emoji: '🧪', order: 999999 },
        })
      ).id;
      productId = (
        await db.product.create({
          data: {
            name: suffix,
            nameEn: suffix,
            emoji: '🧪',
            categoryId,
            isGlobal: false,
            createdById: ownerId,
          },
        })
      ).id;
    });

    afterAll(async () => {
      await cleanUp({
        product: () => productId && db?.product.deleteMany({ where: { id: productId } }),
        category: () => categoryId && db?.category.deleteMany({ where: { id: categoryId } }),
        user: () =>
          db?.user.deleteMany({
            where: { id: { in: [ownerId, otherId, adminId].filter(Boolean) } },
          }),
        db: () => db?.$disconnect(),
      });
    });

    it.each(['demoted', 'deleted'] as const)('rejects a %s administrator', async (change) => {
      const { requireAdmin } = await import('./auth-guards');
      const id = change === 'demoted' ? ownerId : adminId;
      authMock.mockResolvedValue({
        sessionIssuedAt: Math.floor(Date.now() / 1000) + 1,
        user: { id, role: 'ADMIN', isGuest: false },
      });
      if (change === 'demoted') {
        await db.user.update({ where: { id }, data: { role: 'USER' } });
      } else {
        await db.user.delete({ where: { id } });
      }
      expect(await requireAdmin()).toHaveProperty('status', 401);
    });

    it('excludes another user’s private product from the ordinary visibility lookup', async () => {
      const { visibleProductsWhere } = await import('./product-visibility');
      expect(
        await db.product.findFirst({
          where: { AND: [{ id: productId }, visibleProductsWhere({ userId: otherId })] },
        })
      ).toBeNull();
      expect(
        await db.product.findFirst({
          where: { AND: [{ id: productId }, visibleProductsWhere({ userId: ownerId })] },
        })
      ).not.toBeNull();
    });
  }
);
