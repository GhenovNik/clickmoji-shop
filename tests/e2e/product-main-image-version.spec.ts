import { withCleanup } from '../../src/test/disposable-cleanup';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { expect, test } from '@playwright/test';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import { mockModalAdmin } from './fixtures/modal-footer';
import {
  MODAL_FOOTER_DB_ENV,
  requireModalFooterDatabaseUrl,
} from './fixtures/modal-footer-db-config';

const id = 'age1908-stale-browser-tab';
const name = 'Груша для проверки вкладок';
const imageUrl = 'https://utfs.io/f/age1908-browser-pear.webp';
const englishUrl = 'https://utfs.io/f/age1908-browser-pear-en.webp';

// The synthetic image must reach the route fixture even in the second tab.
test.use({ serviceWorkers: 'block' });

test('an open product form preserves a label saved in another tab', async ({ page }) => {
  test.setTimeout(60_000);
  const url = requireModalFooterDatabaseUrl(process.env[MODAL_FOOTER_DB_ENV]);
  const db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  const read = () => db.product.findUniqueOrThrow({ where: { id } });
  const categories: string[] = [];
  const scenario = async () => {
    const category = await db.category.create({
      data: { id, name, nameEn: name, emoji: '🍐', order: 1908 },
    });
    categories.push(category.id);
    await db.product.create({
      data: {
        id,
        categoryId: id,
        name,
        nameEn: 'Pear',
        emoji: '🍐',
        isGlobal: true,
        isCustom: true,
        imageUrl,
        localizedImages: { en: englishUrl },
        imageUrlEn: englishUrl,
      },
    });
    await mockModalAdmin(page);
    await page.unroute('**/api/**');
    await page.route('https://**/*', (route) => route.abort());
    await page.route(imageUrl, (route) =>
      route.fulfill({ path: 'public/icon.svg', contentType: 'image/svg+xml' })
    );
    await page.goto('/admin/products');
    const row = page.locator(`#product-${id}:visible`);
    const edit = row.getByRole('button', { name: 'Редактировать' });
    await edit.click();
    const save = page.getByRole('button', { name: 'Сохранить изменения' });
    const form = page.locator('form').filter({ has: save });
    const nameField = form.getByRole('textbox').first();
    await expect(nameField).toHaveValue(name);

    const report = await page.context().newPage();
    try {
      await report.route('https://**/*', (route) => route.abort());
      await report.route(imageUrl, (route) =>
        route.fulfill({ path: 'public/icon.svg', contentType: 'image/svg+xml' })
      );
      await report.goto('/admin/image-locales');
      await expect(report.getByRole('button', { name: 'Выйти' })).toBeVisible();
      const item = report.locator('details').filter({ hasText: name });
      await item.locator('summary').click();
      await expect
        .poll(() => item.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
      await item.getByRole('button', { name: 'Без текста' }).click();
      await expect.poll(async () => (await read()).imageTextLocale).toBe('none');
    } finally {
      await report.close();
    }
    await page.bringToFront();

    const submit = async () => {
      const saved = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/products/${id}`) && response.request().method() === 'PUT'
      );
      await save.click();
      return saved;
    };
    const customImage = form.getByRole('checkbox', { name: 'Кастомное изображение' });
    page.on('dialog', (dialog) => dialog.accept());
    await nameField.fill(`${name} обновлена`);
    await customImage.uncheck();
    // Replay the wire format emitted by an editor loaded before the version field shipped.
    await page.route(
      `**/api/products/${id}`,
      async (route) => {
        const { mainImageBaseline, ...snapshot } = route.request().postDataJSON();
        expect(mainImageBaseline).toBeDefined();
        await route.continue({ postData: { ...snapshot, localizedImages: { en: null } } });
      },
      { times: 1 }
    );
    const stale = await submit();
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'MAIN_IMAGE_CONFLICT' });
    expect(await read()).toMatchObject({
      name,
      imageUrl,
      imageTextLocale: 'none',
      isCustom: true,
      localizedImages: { en: englishUrl },
      imageUrlEn: englishUrl,
    });
    await expect(nameField).toHaveValue(`${name} обновлена`);
    await expect(customImage).not.toBeChecked();

    const versioned = await submit();
    expect(versioned.status()).toBe(409);
    expect(await versioned.json()).toMatchObject({ code: 'MAIN_IMAGE_CONFLICT' });

    await customImage.check();
    const ordinary = await submit();
    expect(ordinary.status()).toBe(200);
    const body = ordinary.request().postDataJSON();
    for (const field of ['mainImageBaseline', 'imageUrl', 'imageTextLocale', 'isCustom']) {
      expect(body).not.toHaveProperty(field);
    }
    expect(await read()).toMatchObject({
      name: `${name} обновлена`,
      imageUrl,
      imageTextLocale: 'none',
    });

    await expect(form).toBeHidden();
    await expect(row).toContainText(`${name} обновлена`);
    await edit.click();
    await customImage.uncheck();
    const fresh = await submit();
    expect(fresh.status()).toBe(200);
    expect(fresh.request().postDataJSON()).toMatchObject({
      mainImageBaseline: { imageUrl, imageTextLocale: 'none', isCustom: true },
      imageUrl: null,
      imageTextLocale: null,
      isCustom: false,
    });
    expect(await read()).toMatchObject({ imageUrl: null, imageTextLocale: null, isCustom: false });
  };
  await withCleanup(scenario, {
    category: () => db.category.deleteMany({ where: { id: { in: categories } } }),
    client: () => db.$disconnect(),
  });
});
