import { test, expect } from '@playwright/test';
import { mockPublicCatalog } from './fixtures/auth';
import { mockModalAdmin } from './fixtures/modal-footer';

test.describe('Interface language', () => {
  test.beforeEach(async ({ page }) => {
    await mockPublicCatalog(page);
  });

  test('an English browser gets the English UI on the first response @smoke', async ({
    browser,
  }) => {
    const context = await browser.newContext({ locale: 'en-US' });
    const page = await context.newPage();
    await mockPublicCatalog(page);

    await page.goto('/');

    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('main').getByRole('button', { name: 'Start' })).toBeVisible();
    await context.close();
  });

  test('the switcher changes the language in place and remembers it @smoke', async ({ page }) => {
    await page.goto('/categories');
    await expect(page.getByRole('heading', { name: /Выберите категорию/ })).toBeVisible();

    await page
      .getByRole('group', { name: /Сменить язык/ })
      .getByRole('button', { name: 'en' })
      .click();

    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page).toHaveURL(/\/categories$/);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  });

  // AGE-2094: the owner (ADMIN_OWNER_ID is the fixture admin in playwright.config.ts) sees a
  // Russian console whatever the shopper language, and the saved shopper language survives.
  test('the owner console is Russian at 375 px and the shop keeps English', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await mockModalAdmin(page);
    await page.context().addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: baseURL! }]);
    const localeCookie = async () =>
      (await page.context().cookies()).find((cookie) => cookie.name === 'NEXT_LOCALE')?.value;
    const adminSetCookies: string[] = [];
    page.on('response', async (response) => {
      if (!new URL(response.url()).pathname.startsWith('/admin')) return;
      const setCookie = await response.headerValue('set-cookie');
      if (setCookie) adminSetCookies.push(setCookie);
    });
    const switcher = page.locator('header [role="group"]');
    const expectRussianConsole = async () => {
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      await expect(page.getByRole('heading', { level: 1, name: 'Админ-панель' })).toBeVisible();
      await expect(
        page.getByRole('link', { name: /Управление категориями|Категории/ }).first()
      ).toBeVisible();
      await expect(page.getByText('Admin panel')).toHaveCount(0);
      await expect(switcher).toHaveCount(0);
    };
    const expectEnglishShop = async () => {
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(page.getByRole('group', { name: 'Change language' })).toBeVisible();
    };

    await page.goto('/categories');
    await expectEnglishShop();

    // Direct URL into administration.
    await page.goto('/admin');
    await expectRussianConsole();
    await page.screenshot({ path: test.info().outputPath('owner-admin-375.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375
    );

    // Client navigation back to the shop and into administration again.
    await page.locator('header a[href="/"]').first().click();
    await expect(page).toHaveURL(/\/$/);
    await expectEnglishShop();
    await page.locator('header a[href="/admin"]').click();
    await expect(page).toHaveURL(/\/admin$/);
    await expectRussianConsole();

    // Direct URL back to the shop.
    await page.goto('/categories');
    await expectEnglishShop();

    expect(await localeCookie()).toBe('en');
    expect(adminSetCookies.join('\n')).not.toMatch(/NEXT_LOCALE|session-token/);
  });
});
