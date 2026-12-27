import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { mockPublicCatalog } from './fixtures/auth';

type LandingCopy = {
  home: typeof import('../../src/i18n/messages/ru/home.json');
  nav: typeof import('../../src/i18n/messages/ru/nav.json');
};

function loadCopy(locale: 'ru' | 'en' | 'es'): LandingCopy {
  const base = path.join(process.cwd(), 'src/i18n/messages', locale);
  return {
    home: JSON.parse(readFileSync(path.join(base, 'home.json'), 'utf8')),
    nav: JSON.parse(readFileSync(path.join(base, 'nav.json'), 'utf8')),
  };
}

for (const locale of ['ru', 'en', 'es'] as const) {
  for (const width of [375, 1440] as const) {
    test.describe(`Landing (${locale}, ${width}px)`, () => {
      test.use({
        viewport: { width, height: width === 375 ? 812 : 900 },
        hasTouch: width === 375,
        isMobile: width === 375,
      });

      test('keeps practice isolated, with an optional walkthrough and one Start CTA @smoke', async ({
        page,
      }, testInfo) => {
        const copy = loadCopy(locale);
        await mockPublicCatalog(page);
        await page
          .context()
          .addCookies([{ name: 'NEXT_LOCALE', value: locale, domain: 'localhost', path: '/' }]);

        const calls: string[] = [];
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (path === '/api/categories' || request.method() === 'POST') calls.push(path);
        });
        await page.goto('/');
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await page.evaluate(() => document.fonts.ready);

        const main = page.getByRole('main');
        const startLabel = copy.home.actions.start;
        const startButton = main.getByRole('button', { name: startLabel, exact: true });
        await expect(main.locator('figure')).toHaveCount(0);
        await expect(main.getByRole('link')).toHaveCount(0);
        await expect(startButton).toBeVisible();

        // Keep normal login and registration links available in the header.
        const header = page.locator('header');
        await expect(header.getByRole('link', { name: copy.nav.login, exact: true })).toBeVisible();
        await expect(
          header.getByRole('link', { name: copy.nav.register, exact: true })
        ).toBeVisible();

        const { basket, guide } = copy.home;
        for (const name of [basket.apple, basket.bread, basket.milk]) {
          const button = main.getByRole('button', { name, exact: true });
          await expect
            .poll(() =>
              button.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth)
            )
            .toBeGreaterThan(0);
          await button.click();
          await expect(button).toHaveAttribute('aria-pressed', 'true');
        }
        await main.getByRole('button', { name: basket.again }).click();
        const help = main.getByRole('button', { name: guide.title });
        await help.click();
        const demo = page.getByRole('dialog', { name: guide.title });
        await expect(demo).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(help).toBeFocused();
        await help.click();
        for (const name of [
          copy.nav.catalog,
          guide.fruits,
          basket.apple,
          guide.addButton,
          basket.apple,
          guide.finish,
        ]) {
          await demo.getByRole('button', { name, exact: true }).click();
        }
        await expect(demo).toHaveCount(0);
        expect(calls).toEqual([]);
        const overflow = await page.evaluate(() => ({
          document: document.documentElement.scrollWidth > window.innerWidth,
          body: document.body.scrollWidth > window.innerWidth,
        }));
        expect(overflow).toEqual({ document: false, body: false });

        const screenshotPath = testInfo.outputPath(`landing-${width}-${locale}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' });
        await testInfo.attach(`landing-${width}-${locale}`, {
          path: screenshotPath,
          contentType: 'image/png',
        });

        await startButton.click();
        await expect(page).toHaveURL(/\/categories$/);
      });
    });
  }
}

test.describe('The demo again', () => {
  const { basket } = loadCopy('ru').home;
  const products = [basket.apple, basket.bread, basket.milk];
  const product = (page: Page, name: string) =>
    page.getByRole('main').getByRole('button', { name, exact: true });
  const again = (page: Page) =>
    page.getByRole('main').getByRole('button', { name: basket.again, exact: true });

  for (const key of ['Enter', 'Space']) {
    test(`${key} on the button leads the focus to the first product @smoke`, async ({ page }) => {
      await mockPublicCatalog(page);
      await page.goto('/');
      // Until the page is interactive a press does nothing, so the first one is repeated.
      await expect(async () => {
        await product(page, products[0]).press(key);
        await expect(product(page, products[0])).toHaveAttribute('aria-pressed', 'true', {
          timeout: 500,
        });
      }).toPass();
      for (const name of products.slice(1)) await product(page, name).press(key);

      // The way of a person with a keyboard: from the last product one Tab leads to the button.
      await page.keyboard.press('Tab');
      await expect(again(page)).toBeFocused();
      await page.keyboard.press(key);

      await expect(again(page)).toHaveCount(0);
      await expect(product(page, products[0])).toBeFocused();
      // The same key press must not put the product back into the basket.
      for (const name of products)
        await expect(product(page, name)).toHaveAttribute('aria-pressed', 'false');
      await page.keyboard.press('Tab');
      await expect(product(page, products[1])).toBeFocused();
    });
  }

  for (const pointer of ['mouse', 'finger'] as const) {
    test.describe(`with a ${pointer}`, () => {
      test.use({ viewport: { width: 375, height: 600 }, hasTouch: pointer === 'finger' });

      test('a press does not scroll the page @smoke', async ({ page }) => {
        await mockPublicCatalog(page);
        await page.goto('/');
        await expect(async () => {
          await product(page, products[0]).click();
          await expect(product(page, products[0])).toHaveAttribute('aria-pressed', 'true', {
            timeout: 500,
          });
        }).toPass();
        for (const name of products.slice(1)) await product(page, name).click();
        await expect(again(page)).toBeVisible();
        // A longer page, as with large text: the products are above the screen, the button is on it.
        await page.addStyleTag({ content: 'main [aria-live] { margin-top: 700px; }' });
        const box = (await again(page).boundingBox())!;
        await page.evaluate((top) => window.scrollBy(0, top), box.y - 300);
        const before = await page.evaluate(() => window.scrollY);
        const apple = (await product(page, products[0]).boundingBox())!;
        expect(apple.y, 'the first product is above the screen').toBeLessThan(0);

        const { x, y, width, height } = (await again(page).boundingBox())!;
        const point = [x + width / 2, y + height / 2] as const;
        await (pointer === 'finger' ? page.touchscreen.tap(...point) : page.mouse.click(...point));

        await expect(again(page)).toHaveCount(0);
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.scrollY)).toBe(before);
      });
    });
  }
});

const categoryKit = path.join(process.cwd(), 'docs/emoji-batches/age-1919');
const categoryManifest: {
  batch: string;
  cells: { cell: number; name: string; nameEn: string }[];
}[] = JSON.parse(readFileSync(path.join(categoryKit, 'manifest.json'), 'utf8'));
const categoryPictures = categoryManifest
  .flatMap(({ batch, cells }) => cells.map((cell) => ({ batch, ...cell })))
  .map(({ batch, cell, name, nameEn }, order) => {
    const filename = `${batch}-${cell}.webp`;
    return {
      id: `${batch}-${cell}`,
      name,
      nameEn,
      emoji: '📦',
      isCustom: true,
      imageUrl: `https://3kv5vvupx6.ufs.sh/f/${filename}`,
      order,
    };
  });

for (const language of ['ru-RU', 'en-US', 'es-ES']) {
  test.describe(`Category pictures for ${language}`, () => {
    test.use({ locale: language });

    test('shows all 19 pictures in the catalog', async ({ page }) => {
      await mockPublicCatalog(page);
      await page.route('**/api/categories', (route) => route.fulfill({ json: categoryPictures }));
      await page.route('**/_next/image?*', async (route) => {
        const requestedUrl = new URL(route.request().url()).searchParams.get('url');
        const fixture = categoryPictures.find(({ imageUrl }) => imageUrl === requestedUrl);
        if (!fixture) return route.continue();
        await route.fulfill({
          contentType: 'image/webp',
          path: path.join(categoryKit, 'normalized', `${fixture.id}.webp`),
        });
      });

      const locale = language.split('-')[0];
      const pathname = '/categories';
      await page.goto(pathname);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      const categoryLinks = page.locator('main a[href^="/categories/"][href$="/products"]');
      await expect(categoryLinks).toHaveCount(19);

      for (const [index, fixture] of categoryPictures.entries()) {
        const link = categoryLinks.nth(index);
        await expect(link).toHaveAttribute('href', `/categories/${fixture.id}/products`);
        if (locale !== 'es')
          await expect(link).toContainText(locale === 'ru' ? fixture.name : fixture.nameEn);
        const image = link.locator('img');
        await image.scrollIntoViewIfNeeded();
        const source = await image.getAttribute('src');
        expect(new URL(source!, 'http://localhost').searchParams.get('url')).toBe(fixture.imageUrl);
        await expect
          .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
          .toBe(256);
      }
    });
  });
}
