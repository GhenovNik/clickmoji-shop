import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  E2E_LIST_ID,
  createShoppingItem,
  e2eCategory,
  e2eMilkProduct,
  mockAuthenticatedShopping,
  mockPublicCatalog,
} from './fixtures/auth';

// AGE-2104: on a phone every control is visible, large enough and in its own place.

test.use({ hasTouch: true, isMobile: true });
const WIDTHS = [320, 360, 375];
const LOCALES = ['ru', 'en', 'es'] as const;
type Locale = (typeof LOCALES)[number];
type Box = { left: number; top: number; right: number; bottom: number };

const NOTED = { ...createShoppingItem('noted'), note: 'Взять две упаковки' };
const DONE = { ...createShoppingItem('done'), note: 'Взять одну', isPurchased: true };

// Long enough for all the lines of its card in each language.
const PRODUCT = {
  ...e2eMilkProduct,
  id: 'long',
  name: 'Таблетки для посудомоечной машины',
  nameEn: 'Dishwasher detergent tablets',
  nameEs: 'Pastillas para lavavajillas automático',
  variants: [
    {
      id: 'variant',
      name: 'Экологичные большие',
      nameEn: 'Ecological large pack',
      nameEs: 'Ecológicas paquete grande',
      imageUrl: null,
    },
  ],
};

const SHORT_NAMES = [
  { name: 'Молоко', nameEn: 'Milk', nameEs: 'Leche' },
  { name: 'Кефир', nameEn: 'Kefir', nameEs: 'Kéfir' },
  { name: 'Сметана', nameEn: 'Sour cream', nameEs: 'Nata agria' },
  { name: 'Помидоры', nameEn: 'Tomatoes', nameEs: 'Tomates' },
  { name: 'Картофель', nameEn: 'Potatoes', nameEs: 'Patatas' },
];

const SHORT_VARIANT = {
  id: 'short-variant',
  name: 'Лимон',
  nameEn: 'Lemon scent',
  nameEs: 'Limón',
  imageUrl: null,
};

async function phone(page: Page, width: number, locale: Locale) {
  await page.setViewportSize({ width, height: 740 });
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: locale, domain: 'localhost', path: '/' }]);
}

const boxOf = (target: Locator) =>
  target.evaluate((element): Box => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  });

/** The drawn text, not the element around it. */
const textBox = (target: Locator) =>
  target.evaluate((element): Box => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, top, right, bottom } = range.getBoundingClientRect();
    return { left, top, right, bottom };
  });

/** The names of the fonts that the browser has really drawn the texts with. */
async function drawnFonts(page: Page, selector: string) {
  const client = await page.context().newCDPSession(page);
  await client.send('DOM.enable');
  await client.send('CSS.enable');
  const { root } = await client.send('DOM.getDocument');
  const { nodeIds } = await client.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  const names = new Set<string>();
  for (const nodeId of nodeIds) {
    const { fonts } = await client.send('CSS.getPlatformFontsForNode', { nodeId });
    fonts.forEach(({ familyName }) => names.add(familyName));
  }
  await client.detach();
  return [...names].join();
}

const overlap = (a: Box, b: Box) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

async function expectArea(target: Locator, min: number) {
  const box = await boxOf(target);
  expect.soft(box.right - box.left, `width of ${target}`).toBeGreaterThanOrEqual(min);
  expect.soft(box.bottom - box.top, `height of ${target}`).toBeGreaterThanOrEqual(min);
  return box;
}

/** A finger on any part of the area, its corners too, meets the control itself. */
const expectReachedEverywhere = async (target: Locator) =>
  expect
    .soft(
      await target.evaluate((element) => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return [left + 1, right - 1].flatMap((x) =>
          [top + 1, bottom - 1].map((y) => element.contains(document.elementFromPoint(x, y)))
        );
      }),
      `corners of ${target}`
    )
    .toEqual([true, true, true, true]);

/** Every pair of the visible controls inside `scope` has its own area. */
async function expectNoOverlap(controls: Locator) {
  const boxes = await Promise.all((await controls.all()).map(boxOf));
  expect(boxes.length).toBeGreaterThan(1);
  boxes.forEach((a, i) =>
    boxes.slice(i + 1).forEach((b, j) => {
      expect.soft(overlap(a, b), `controls ${i} and ${i + 1 + j} overlap`).toBe(false);
    })
  );
}

const expectNoSidewaysScroll = async (page: Page) =>
  expect
    .soft(await page.evaluate(() => document.documentElement.scrollWidth))
    // Not `innerWidth`: a phone zooms out to show a page that is too wide.
    .toBeLessThanOrEqual(page.viewportSize()!.width);

async function expectMenuFits(page: Page, width: number) {
  const items = await page.locator('nav.fixed a').all();
  expect(items).toHaveLength(5);
  let previous = 0;
  for (const link of items) {
    const label = link.locator('span').last();
    const [item, text] = [await boxOf(link), await textBox(label)];
    const name = await label.textContent();
    expect.soft(text.left, `${name}: starts in its item`).toBeGreaterThanOrEqual(item.left);
    expect.soft(text.right, `${name}: ends in its item`).toBeLessThanOrEqual(item.right);
    expect.soft(text.left - previous, `${name}: gap before it`).toBeGreaterThanOrEqual(2);
    expect.soft(text.right, `${name}: on the screen`).toBeLessThanOrEqual(width);
    expect.soft(text.bottom, `${name}: above the edge`).toBeLessThanOrEqual(740);
    expect
      .soft(
        await label.evaluate((element) => element.scrollWidth - element.clientWidth),
        `${name}: whole`
      )
      .toBeLessThanOrEqual(0);
    previous = text.right;
  }
}

for (const locale of LOCALES) {
  test.describe(`phone, ${locale}`, () => {
    test('the labels of the bottom menu stand apart, also with a large font', async ({ page }) => {
      await mockAuthenticatedShopping(page);
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto('/lists');
        await expect(page.locator('nav.fixed a')).toHaveCount(5);
        await page.evaluate(() => document.fonts.ready);
        await expectMenuFits(page, width);
        for (const size of ['24px', '32px']) {
          await page.evaluate((value) => (document.documentElement.style.fontSize = value), size);
          await expectMenuFits(page, width);
        }
      }
    });

    test('the labels stand apart in the system font too', async ({ page }) => {
      await mockAuthenticatedShopping(page);
      await page.route('**/*.woff2', (route) => route.abort());
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto('/lists');
        await expect(page.locator('nav.fixed a')).toHaveCount(5);
        await expectMenuFits(page, width);
      }
    });

    test('the placeholders of the products stay on the screen', async ({ page }) => {
      await mockAuthenticatedShopping(page);
      await page.route('**/api/products*', () => {});
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto(`/categories/${e2eCategory.id}/products`);
        const parts = page.getByTestId('products-grid').locator('*');
        await expect(parts.first()).toBeVisible();
        const right = await parts.evaluateAll((elements) =>
          Math.max(...elements.map((element) => element.getBoundingClientRect().right))
        );
        expect.soft(right, `${width}`).toBeLessThanOrEqual(width);
        await expectNoSidewaysScroll(page);
      }
    });

    test('the variant chip leaves the name of the product free', async ({ page }) => {
      await mockAuthenticatedShopping(page);
      await page.route('**/api/products*', (route) =>
        route.fulfill({ json: [PRODUCT, { ...PRODUCT, id: 'short', variants: [SHORT_VARIANT] }] })
      );
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto(`/categories/${e2eCategory.id}/products`);
        const card = page.getByTestId('product-card').first();
        const chip = page.getByTestId('products-grid').locator('[aria-haspopup=dialog]').first();
        await expect(card).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const check = async (state: string) => {
          for (const line of await card.locator('span[lang]').all())
            expect
              .soft(overlap(await boxOf(line), await boxOf(chip)), `${width} ${state}`)
              .toBe(false);
        };
        await check('before a choice');
        await chip.click();
        await page.getByTestId('variant-card').click();
        await expect(chip).toHaveClass(/bg-green-500/);
        // The card changes its size with a transition.
        await page.waitForTimeout(300);
        await check('with the variant');

        const other = page.getByTestId('products-grid').locator('[aria-haspopup=dialog]').nth(1);
        const empty = await boxOf(other);
        await other.click();
        await page.getByTestId('variant-card').click();
        await expect(other).toHaveClass(/bg-green-500/);
        await page.waitForTimeout(300);
        for (const [picked, variant] of [
          [chip, PRODUCT.variants[0]],
          [other, SHORT_VARIANT],
        ] as const) {
          // The main name with the English one after it (AGE-1667); in English there is one name.
          const names = {
            ru: `${variant.name} ${variant.nameEn}`,
            en: variant.nameEn,
            es: `${variant.nameEs} ${variant.nameEn}`,
          };
          await expect.soft(picked).toHaveAccessibleName(names[locale]);
          const box = await boxOf(picked);
          expect
            .soft(box.bottom - box.top, `${width}: one line`)
            .toBeLessThanOrEqual(empty.bottom - empty.top + 0.5);
          const [main, english] = await Promise.all(
            (await picked.locator('span[lang]').all()).map(boxOf)
          );
          if (locale === 'en') expect.soft(english).toBeUndefined();
          else {
            expect.soft(english.left, `${width}: after the main name`).toBeGreaterThan(main.right);
            expect.soft(english.right, `${width}: in the chip`).toBeLessThanOrEqual(box.right);
            // Room for a letter and "…" at least.
            expect.soft(english.right - english.left, `${width}: is seen`).toBeGreaterThan(13);
          }
        }
        // The English name gives way first: a short main name stays whole.
        expect
          .soft(
            await other
              .locator('span[lang]')
              .first()
              .evaluate((element) => element.scrollWidth - element.clientWidth),
            `${width}: main name`
          )
          .toBeLessThanOrEqual(0);
      }
    });

    test('the controls have the area of a finger', async ({ page }) => {
      await mockAuthenticatedShopping(page, [NOTED, DONE]);
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto('/lists');
        const remove = page.locator('main a[href^="/lists/"] ~ button');
        await expectArea(remove, 44);
        const legal = page.locator('footer a');
        for (const link of await legal.all()) await expectArea(link, 44);
        await expectNoOverlap(legal);
        await expectNoSidewaysScroll(page);

        await page.goto(`/lists/${E2E_LIST_ID}`);
        const row = page.locator('[data-item-id=noted]');
        await expect(row).toBeVisible();
        // The view is remembered from the width before.
        await page.locator('main [role=group] > button').first().click();
        const edit = row.locator('button:has(.lucide-message-square-plus)');
        const note = row.locator('button[aria-expanded]');
        await expectArea(edit, 44);
        await expectArea(note, 44);
        await expectNoOverlap(row.locator('button'));
        // The compact row keeps its height (docs/AGE-1539-compact-list.md).
        const compact = await boxOf(row);
        expect.soft(compact.bottom - compact.top).toBeLessThanOrEqual(64);
        await note.click();
        await expect(note).toHaveAttribute('aria-expanded', 'true');
        await expectArea(note, 44);
        await expectNoOverlap(row.locator('button'));
        await edit.click();
        await expectArea(row.locator('input'), 44);
        await expectArea(row.locator('input ~ button'), 44);
        await row.locator('input').press('Escape');

        // A tile is smaller: not below the smallest allowed area.
        await page.locator('main [role=group] > button[aria-pressed=false]').click();
        await expectArea(edit, 24);
        await expectArea(note, 24);
        await expectNoOverlap(row.locator('button'));
        await expectNoSidewaysScroll(page);
      }
    });

    test('the cross of the import window has the area of a finger', async ({ page }) => {
      await mockAuthenticatedShopping(page);
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto(`/lists/${E2E_LIST_ID}`);
        await page.getByRole('button', { name: /Импорт из текста|Import from text|texto/ }).click();
        const dialog = page.getByRole('dialog');
        const header = dialog.locator('.modal-header');
        const cross = header.getByRole('button');
        await expect(cross).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const area = await expectArea(cross, 44);
        await expectReachedEverywhere(cross);
        await expectNoOverlap(
          dialog.locator('button, textarea, input, label').filter({ visible: true })
        );

        const title = header.getByRole('heading');
        const text = await textBox(title);
        expect
          .soft(text.left, `${width}: title`)
          .toBeGreaterThanOrEqual((await boxOf(header)).left);
        expect.soft(text.right, `${width}: title`).toBeLessThanOrEqual(area.left);
        // The window stands inside the safe area, so what is inside the window does too.
        expect.soft(area.right, `${width}: cross`).toBeLessThan((await boxOf(header)).right);
        const { top, bottom } = await boxOf(header);
        // One line of the title and the paddings, as with the small cross.
        expect.soft(bottom - top, `${width}: header`).toBeLessThanOrEqual(64.5);
        await expectNoSidewaysScroll(page);
        await cross.tap({ position: { x: 2, y: 2 } });
        await expect(dialog).toHaveCount(0);
      }
    });

    for (const role of ['USER', 'ADMIN']) {
      test(`"Sign out" has the area of a finger in the header of ${role}`, async ({ page }) => {
        await mockAuthenticatedShopping(page);
        await page.route('**/api/auth/session', (route) =>
          route.fulfill({
            json: {
              user: { id: 'u', name: 'E2E User', email: 'user@example.com', role },
              expires: '2099-01-01T00:00:00.000Z',
            },
          })
        );
        const header = page.getByRole('banner');
        const signOut = header.locator('button').last();
        const account = header.locator('a[href="/account"]');
        for (const width of WIDTHS) {
          await phone(page, width, locale);
          // The second page has no bottom navigation: the header shows the account link there.
          for (const path of ['/lists', '/forgot-password']) {
            await page.goto(path);
            await expect(signOut).not.toHaveAttribute('aria-pressed');
            await expect(account).toBeVisible({ visible: path !== '/lists' });
            await expect(header.locator('a[href="/admin"]')).toHaveCount(role === 'ADMIN' ? 1 : 0);
            await page.evaluate(() => document.fonts.ready);
            const area = await expectArea(signOut, 44);
            await expectReachedEverywhere(signOut);
            await expectNoOverlap(header.locator('a, button').filter({ visible: true }));

            // One row; the whole area keeps the margin of the page, a notch may be behind it.
            const about = `${width} ${path}`;
            const text = await textBox(signOut);
            expect.soft(area.right, about).toBeLessThanOrEqual(width - 15.5);
            expect.soft(text.bottom - text.top, about).toBeLessThan(24);
            const { top, bottom } = await boxOf(header);
            for (const item of await header.locator('a, button').filter({ visible: true }).all()) {
              const box = await boxOf(item);
              expect.soft(box.left, about).toBeGreaterThanOrEqual(0);
              expect.soft(box.right, about).toBeLessThanOrEqual(width);
              expect.soft(box.top, about).toBeGreaterThanOrEqual(top);
              expect.soft(box.bottom, about).toBeLessThanOrEqual(bottom);
              expect.soft((box.top + box.bottom) / 2, about).toBeCloseTo((top + bottom - 1) / 2, 0);
            }
            await expectNoSidewaysScroll(page);
          }
        }
      });
    }

    test('a long name of a product leaves the controls of its item free', async ({ page }) => {
      const long = createShoppingItem('long', { ...PRODUCT, variants: [] });
      await mockAuthenticatedShopping(page, [long, NOTED]);
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto(`/lists/${E2E_LIST_ID}`);
        const row = page.locator('[data-item-id=long]');
        await expect(row).toBeVisible();
        for (const view of ['list', 'grid']) {
          await page
            .locator('main [role=group] > button')
            .nth(view === 'list' ? 0 : 1)
            .click();
          const name = await boxOf(row.locator('span[lang]').first());
          for (const icon of await row.locator('button svg').filter({ visible: true }).all())
            expect.soft(overlap(name, await boxOf(icon)), `${width} ${view}`).toBe(false);
        }
        await expectNoSidewaysScroll(page);
      }
    });

    test('a short name of a product is whole in a tile', async ({ page }) => {
      const items = SHORT_NAMES.flatMap((names, i) => {
        const item = (id: string) => {
          const made = createShoppingItem(`${id}-${i}`);
          // The real answer has the names in all the languages.
          return { ...made, product: { ...made.product, ...names, id: `short-${i}` } };
        };
        return [
          { ...item('plain'), note: null },
          { ...item('noted'), note: 'Взять две упаковки' },
          { ...item('variant'), note: null, variantId: 'v', variant: PRODUCT.variants[0] },
        ];
      });
      await mockAuthenticatedShopping(
        page,
        items as Parameters<typeof mockAuthenticatedShopping>[1]
      );
      for (const width of WIDTHS) {
        await phone(page, width, locale);
        await page.goto(`/lists/${E2E_LIST_ID}`);
        await expect(page.getByTestId('shopping-item')).toHaveCount(items.length);
        await page.locator('main [role=group] > button').nth(1).click();
        await page.evaluate(() => document.fonts.ready);
        for (const { id } of items) {
          const tile = page.locator(`[data-item-id=${id}]`);
          const name = tile.locator('span[lang]').first();
          const text = await name.textContent();
          const about = `${width} ${id} ${text}`;
          const { hidden, lines } = await name.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return {
              hidden: Math.max(
                element.scrollWidth - element.clientWidth,
                element.scrollHeight - element.clientHeight
              ),
              lines: new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size,
            };
          });
          expect.soft(hidden, `${about}: hidden`).toBeLessThanOrEqual(0);
          // An everyday word is not broken either.
          if (!/\s/.test(text!) && text!.length <= 7) expect.soft(lines, `${about}: lines`).toBe(1);
          const box = await textBox(name);
          for (const icon of await tile.locator('button svg').filter({ visible: true }).all())
            expect.soft(overlap(box, await boxOf(icon)), `${about}: icon`).toBe(false);
          const others = tile.locator(
            'button[aria-expanded] > span:last-child, .rounded-full.font-bold'
          );
          for (const other of await others.all())
            expect.soft(overlap(box, await boxOf(other)), `${about}: text`).toBe(false);
          await expectArea(tile.locator('button[aria-pressed]'), 44);
        }
        await expectNoSidewaysScroll(page);
      }
    });

    for (const width of WIDTHS) {
      // One page per width: the browser keeps a font that it has loaded once.
      test(`a font that comes late does not move the start button (${width})`, async ({ page }) => {
        await mockPublicCatalog(page);
        const held: (() => void)[] = [];
        let late = true;
        await page.route('**/*.woff2', async (route) => {
          if (late) await new Promise<void>((resolve) => held.push(resolve));
          await route.continue();
        });
        await phone(page, width, locale);
        await page.goto('/', { waitUntil: 'domcontentloaded' });
        const start = page.locator('main button').filter({ hasText: /\S/ }).first();
        await expect(start).toBeVisible();
        await expect.poll(() => held.length).toBeGreaterThan(0);
        // Longer than the time the browser waits for a font before it draws the text.
        await page.waitForTimeout(400);
        // The page is mounted anew when the session answers; a button taken out has no box.
        await expect.poll(async () => (await boxOf(start)).bottom).toBeGreaterThan(0);
        const before = await boxOf(start);
        expect(await drawnFonts(page, 'main h1, main button, main p')).not.toMatch(/Nunito|Rubik/);
        late = false;
        held.forEach((resume) => resume());
        await expect
          .poll(() => drawnFonts(page, 'main h1, main button, main p'))
          .toMatch(/^(Nunito|Rubik)[^,]*(,(Nunito|Rubik)[^,]*)*$/);
        await page.waitForTimeout(300);
        expect(await boxOf(start)).toEqual(before);
      });
    }
  });
}

test.describe('the delete button of a list', () => {
  const remove = (page: Page) => page.getByRole('button', { name: 'Удалить список' });
  const opacity = (target: Locator) =>
    target.evaluate((element) => Number(getComputedStyle(element).opacity));

  test('is visible on a touch screen, and deletes only after "yes"', async ({ page }) => {
    await mockAuthenticatedShopping(page);
    const deleted: string[] = [];
    await page.route(`**/api/lists/${E2E_LIST_ID}`, async (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      deleted.push(route.request().url());
      await route.fulfill({ json: { ok: true } });
    });
    await phone(page, 360, 'ru');
    await page.goto('/lists');
    await expect(remove(page)).toBeVisible();
    expect(await opacity(remove(page))).toBe(1);

    page.once('dialog', (dialog) => dialog.dismiss());
    await remove(page).tap();
    await expect(remove(page)).toBeVisible();
    expect(deleted).toEqual([]);

    page.once('dialog', (dialog) => dialog.accept());
    await remove(page).tap();
    await expect.poll(() => deleted.length).toBe(1);
  });
});

test.describe('the delete button of a list with a mouse', () => {
  test.use({ hasTouch: false, isMobile: false });

  test('appears when the keyboard reaches it', async ({ page }) => {
    await mockAuthenticatedShopping(page);
    await phone(page, 1000, 'ru');
    await page.goto('/lists');
    const remove = page.getByRole('button', { name: 'Удалить список' });
    await page.getByRole('main').locator(`a[href="/lists/${E2E_LIST_ID}"]`).focus();
    await page.keyboard.press('Tab');
    await expect(remove).toBeFocused();
    await expect(remove).toHaveCSS('opacity', '1');
  });
});

test('after a registration no empty form comes back before the next screen', async ({ page }) => {
  await mockPublicCatalog(page);
  let signedIn = false;
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/auth/csrf') return route.fulfill({ json: { csrfToken: 'e2e' } });
    if (pathname === '/api/auth/providers')
      return route.fulfill({ json: { credentials: { id: 'credentials', type: 'credentials' } } });
    if (pathname === '/api/auth/register')
      return route.fulfill({ json: { requiresEmailVerification: false, user: { id: 'u' } } });
    if (pathname === '/api/auth/callback/credentials') {
      signedIn = true;
      return route.fulfill({ json: { url: new URL('/', page.url()).href } });
    }
    if (pathname === '/api/auth/session' && signedIn) {
      return route.fulfill({
        json: {
          user: { id: 'u', email: 'user@example.com', role: 'USER' },
          expires: '2099-01-01T00:00:00.000Z',
        },
      });
    }
    return route.fallback();
  });
  await phone(page, 360, 'ru');
  await page.goto('/register');
  await page.waitForLoadState('networkidle');
  await page.locator('#email').fill('user@example.com');
  await page.locator('#password').fill('password1');
  await page.locator('#confirmPassword').fill('password1');
  // The next screen is slow, so that whatever stands before it is seen.
  await page.route(
    (url) => url.pathname === '/',
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    }
  );
  await page.evaluate(() => {
    const store = window as unknown as { emptyForm: number };
    store.emptyForm = 0;
    const look = () => {
      const email = document.querySelector<HTMLInputElement>('#email');
      if (email && !email.value) store.emptyForm += 1;
      requestAnimationFrame(look);
    };
    look();
  });
  await page.locator('form button[type=submit]').click();
  await expect(page).not.toHaveURL(/register/);
  expect(await page.evaluate(() => (window as unknown as { emptyForm: number }).emptyForm)).toBe(0);
});
