import { expect, test } from '@playwright/test';
import { createShoppingItem, E2E_LIST_ID, mockAuthenticatedShopping } from './fixtures/auth';

for (const width of [375, 1440]) {
  test.describe(`Expanded shopping note evidence at ${width}px`, () => {
    test.use({ viewport: { width, height: 1000 }, hasTouch: width === 375 });
    for (const isPurchased of [false, true]) {
      test(`${isPurchased ? 'purchased' : 'to-buy'} full comment @smoke`, async ({
        page,
      }, testInfo) => {
        const item = createShoppingItem('evidence-item');
        item.isPurchased = isPurchased;
        item.note =
          'Купить два пакета молока без лактозы, проверить срок годности и целостность упаковки.\n' +
          'Если нужного бренда нет, выбрать другой без добавленного сахара. Обязательно сохранить чек.\n' +
          'ДлинноеСловоБезПробелов'.repeat(6);
        await mockAuthenticatedShopping(page, [item]);
        await page.goto(`/lists/${E2E_LIST_ID}`);
        await page.getByRole('button', { name: /^Развернуть комментарий/ }).click();
        const expanded = page.getByRole('button', { name: /^Свернуть комментарий/ });
        await expect(expanded).toHaveAttribute('aria-expanded', 'true');
        await expect(expanded.locator('span').last()).toHaveText(item.note);
        await expect(page.getByRole('button', { name: 'Куплено: Молоко' })).toHaveAttribute(
          'aria-pressed',
          String(isPurchased)
        );
        await page.evaluate(() => document.fonts.ready);
        const screenshot = await page.screenshot({
          path: testInfo.outputPath(
            `shopping-note-${width}-${isPurchased ? 'purchased' : 'to-buy'}.png`
          ),
          fullPage: true,
        });
        await testInfo.attach('expanded-comment', { body: screenshot, contentType: 'image/png' });
      });
    }
  });
}

test('purchase taps remain ordered through a browser reconnect @smoke', async ({
  page,
  context,
}) => {
  const item = createShoppingItem('reconnect-item');
  const state = await mockAuthenticatedShopping(page, [item]);
  const bodies: unknown[] = [];
  let active = 0;
  let maxActive = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  await page.route(`**/api/lists/${E2E_LIST_ID}/items/${item.id}`, async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    active++;
    maxActive = Math.max(maxActive, active);
    const body = route.request().postDataJSON();
    bodies.push(body);
    if (bodies.length === 1) await firstGate;
    item.isPurchased = body.isPurchased;
    active--;
    await route.fulfill({ status: 200, json: item });
  });
  await page.goto(`/lists/${E2E_LIST_ID}`);
  const toggle = page.getByRole('button', { name: 'Куплено: Молоко' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect.poll(() => bodies.length).toBe(1);
  await toggle.click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await context.setOffline(true);
  releaseFirst();
  await expect.poll(() => active).toBe(0);
  await page.waitForTimeout(500);
  expect(bodies).toEqual([{ isPurchased: true }]);
  await context.setOffline(false);
  await expect.poll(() => bodies.length).toBe(3);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(500);
  expect(bodies).toEqual([{ isPurchased: true }, { isPurchased: false }, { isPurchased: true }]);
  expect(maxActive).toBe(1);
  expect(state.items[0].isPurchased).toBe(true);
});
