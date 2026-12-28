import { expect, test } from '@playwright/test';
import { encode } from 'next-auth/jwt';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import { withCleanup } from '../../src/test/disposable-cleanup';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { createPerson } from './fixtures/family-db';
import {
  MODAL_FOOTER_AUTH_SECRET,
  MODAL_FOOTER_DB_ENV,
  requireModalFooterDatabaseUrl,
} from './fixtures/modal-footer-db-config';

test.use({ serviceWorkers: 'block' });

test('one list item after losing a committed POST response and reconnecting @smoke', async ({
  page,
  context,
}) => {
  const url = requireModalFooterDatabaseUrl(process.env[MODAL_FOOTER_DB_ENV]);
  const db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  let userId: string | undefined;
  let categoryId: string | undefined;
  await withCleanup(
    async () => {
      const person = await createPerson(db, 'Покупатель');
      userId = person.id;
      const list = await db.list.create({ data: { userId, name: 'Продукты', isActive: true } });
      const category = await db.category.create({
        data: { name: 'Молочные продукты', nameEn: 'Dairy', emoji: '🥛', order: 2165 },
      });
      categoryId = category.id;
      // The inline search is available on a nonempty list.
      const seed = await db.product.create({
        data: { categoryId, name: 'Сыр', nameEn: 'Cheese', emoji: '🧀' },
      });
      await db.item.create({ data: { listId: list.id, productId: seed.id } });
      const product = await db.product.create({
        data: { categoryId, name: 'Ряженка', nameEn: 'Ryazhenka', emoji: '🥛' },
      });
      await context.addCookies([
        {
          name: 'next-auth.session-token',
          value: await encode({
            secret: MODAL_FOOTER_AUTH_SECRET,
            token: {
              ...person,
              sub: userId,
              role: 'USER',
              sessionIssuedAt: Math.floor(Date.now() / 1000),
            },
            maxAge: 3600,
          }),
          domain: 'localhost',
          path: '/',
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);
      const rows = () =>
        db.item.findMany({
          where: { listId: list.id, productId: product.id },
          select: { id: true, productId: true },
        });
      const endpoint = `/api/lists/${list.id}/items`;
      await page.goto(`/lists/${list.id}`);
      await expect(page.getByRole('heading', { name: /Продукты/ })).toBeVisible();
      const item = page.getByRole('button', { name: 'Куплено: Ряженка', exact: true });
      await expect(item).toHaveCount(0);
      await page.getByPlaceholder('Поиск товаров...').fill('Ряженка');
      const lost = page.waitForEvent(
        'requestfailed',
        (request) => request.url().endsWith(endpoint) && request.method() === 'POST'
      );
      await page.route(
        `**${endpoint}`,
        async (route) => {
          const response = await route.fetch({ maxRedirects: 0 });
          expect(response.status()).toBe(200);
          expect(await rows()).toEqual([{ id: expect.any(String), productId: product.id }]);
          await context.setOffline(true);
          await route.abort('connectionreset');
        },
        { times: 1 }
      );
      await page.getByRole('button', { name: /Ряженка.*Молочные продукты/ }).click();
      await lost;
      const committed = await rows();
      await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
      await context.setOffline(false);
      await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
      // No reload, second click, or synthetic cache invalidation.
      expect(await rows()).toEqual(committed);
      await expect(item, 'After reconnect: one committed row in PostgreSQL').toHaveCount(1, {
        timeout: 12_000,
      });
      await expect(item).toBeVisible();
      expect(await rows()).toEqual(committed);
    },
    {
      user: () => userId && db.user.delete({ where: { id: userId } }),
      category: () => categoryId && db.category.delete({ where: { id: categoryId } }),
      disconnect: () => db.$disconnect(),
    }
  );
});
