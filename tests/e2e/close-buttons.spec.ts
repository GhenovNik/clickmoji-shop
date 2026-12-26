import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  E2E_LIST_ID,
  e2eCategory,
  e2eMilkProduct,
  mockAuthenticatedShopping,
} from './fixtures/auth';

const PRODUCTS = `/categories/${e2eCategory.id}/products?listId=${E2E_LIST_ID}`;
const TOUCH = 44;
// A folder for pictures of the windows; without it none are taken.
const SHOTS = process.env.CLOSE_BUTTONS_SHOTS;

// The insets are those of a phone with a cut-out. The narrow landscape screen is the one where the
// sheet of the variants takes the whole width, so its cross is nearest to the cut-out.
const SCREENS = [
  { name: 'upright', width: 375, height: 812, top: 47, right: 0, bottom: 34, left: 0 },
  { name: 'landscape', width: 812, height: 375, top: 0, right: 47, bottom: 21, left: 47 },
  { name: 'narrow-landscape', width: 630, height: 375, top: 0, right: 47, bottom: 21, left: 47 },
];
type Screen = (typeof SCREENS)[number];

const LONG_WORD = 'Supercalifragilisticoespialidosamente';
const longProduct = {
  ...e2eMilkProduct,
  nameEs: `Leche semidesnatada sin lactosa ${LONG_WORD}`,
  // Enough of them to make the sheet as high as the screen lets it be.
  variants: Array.from({ length: 30 }, (_, index) => ({
    id: `variant-${index}`,
    name: `Вариант ${index + 1}`,
    nameEn: `Variant ${index + 1}`,
    imageUrl: null,
  })),
};

const WINDOWS = [
  { name: 'add-product', opener: /Añadir un producto propio/, title: 'Añadir producto' },
  { name: 'variants', opener: /Variantes · 30/, title: `Variantes de ${longProduct.nameEs}` },
];

async function setInsets(page: Page, { top, right, bottom, left }: Screen) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {
    insets: {
      top,
      topMax: top,
      right,
      rightMax: right,
      bottom,
      bottomMax: bottom,
      left,
      leftMax: left,
    },
  });
}

async function box(locator: Locator) {
  return locator.evaluate((element) => {
    const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
    return { left, top, right, bottom, width, height };
  });
}

/** Where the letters are, which can be wider than the heading that holds them. */
async function textBox(heading: Locator) {
  return heading.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, right } = range.getBoundingClientRect();
    return { left, right };
  });
}

for (const screen of SCREENS) {
  test.describe(`Close buttons, ${screen.name} ${screen.width}x${screen.height}`, () => {
    test.use({
      viewport: { width: screen.width, height: screen.height },
      hasTouch: true,
      isMobile: true,
      serviceWorkers: 'block',
    });

    for (const { name, opener, title } of WINDOWS) {
      test(`${name}: a finger-sized cross outside the cut-out @smoke`, async ({ page }) => {
        await mockAuthenticatedShopping(page);
        await page.route('**/api/products?**', (route) => route.fulfill({ json: [longProduct] }));
        await page
          .context()
          .addCookies([{ name: 'NEXT_LOCALE', value: 'es', domain: 'localhost', path: '/' }]);
        await page.goto(PRODUCTS);
        await setInsets(page, screen);
        // The page is mounted anew once the session arrives; the bottom navigation or the header of
        // an account shows that it has.
        await expect(page.locator('a[href="/account"]:visible').first()).toBeVisible();
        await page.evaluate(() => document.fonts.ready);

        const open = async () => {
          await page.getByRole('button', { name: opener }).tap();
          await expect(page.getByRole('dialog', { name: title })).toBeVisible();
        };
        await open();
        const dialog = page.getByRole('dialog', { name: title });
        const cross = dialog.getByRole('button', { name: 'Cerrar', exact: true });

        if (SHOTS) {
          mkdirSync(SHOTS, { recursive: true });
          await page.screenshot({
            path: path.join(SHOTS, `${name}-${screen.name}.png`),
            animations: 'disabled',
          });
        }

        const area = await box(cross);
        const described = JSON.stringify(area);
        expect.soft(area.width, described).toBeGreaterThanOrEqual(TOUCH);
        expect.soft(area.height, described).toBeGreaterThanOrEqual(TOUCH);
        expect.soft(area.top, described).toBeGreaterThanOrEqual(screen.top);
        expect.soft(area.left, described).toBeGreaterThanOrEqual(screen.left);
        expect.soft(area.right, described).toBeLessThanOrEqual(screen.width - screen.right);
        expect.soft(area.bottom, described).toBeLessThanOrEqual(screen.height - screen.bottom);

        // The title ends before the area starts, and none of it is cut off.
        const heading = dialog.getByRole('heading', { level: 2 });
        expect.soft((await textBox(heading)).right).toBeLessThanOrEqual(area.left);
        expect
          .soft(await dialog.evaluate((panel) => panel.scrollWidth <= panel.clientWidth))
          .toBe(true);

        // A press just inside each corner of a finger-sized square around the cross closes the window.
        const x = (area.left + area.right) / 2;
        const y = (area.top + area.bottom) / 2;
        const reach = TOUCH / 2 - 1;
        for (const [dx, dy] of [
          [-reach, -reach],
          [reach, -reach],
          [-reach, reach],
          [reach, reach],
        ]) {
          if ((await dialog.count()) === 0) await open();
          await page.touchscreen.tap(x + dx, y + dy);
          await expect.soft(dialog, `press at ${dx}, ${dy}`).toHaveCount(0, { timeout: 2000 });
        }
      });
    }
  });
}
