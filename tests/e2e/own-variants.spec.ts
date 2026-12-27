import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '../../src/test/playwright-prisma';
import {
  expect,
  test as base,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { LOCALE_COOKIE, type Locale } from '../../src/i18n/config';
import type { Messages } from '../../src/i18n/messages';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import {
  createPerson,
  disposableDatabaseUrl,
  FAMILY_PASSWORD as PASSWORD,
} from './fixtures/family-db';
import {
  OWN_VARIANTS_DB_ENV,
  OWN_VARIANTS_OFF_ORIGIN as OFF,
  OWN_VARIANTS_ON_ORIGIN as ON,
} from './fixtures/own-variants-servers';

// AGE-1980, AC-9 and the screens of AC-6 and AC-8: a person's own variant of a product, from the
// form, by a long press and by the button "⋯". Started by playwright.own-variants.config.ts only.
// OWN_VARIANTS_E2E_SHOTS names a folder for the pictures, OWN_VARIANTS_E2E_VIDEO one for the
// recordings of the tests of the three entries and of the purchase.
base.skip(!process.env[OWN_VARIANTS_DB_ENV], 'Needs playwright.own-variants.config.ts');

const PARTS = ['api', 'catalog', 'common', 'home', 'lists', 'nav'] as const;
const messagesOf = (locale: Locale) =>
  Object.fromEntries(
    PARTS.map((part) => [
      part,
      JSON.parse(
        readFileSync(path.join(process.cwd(), `src/i18n/messages/${locale}/${part}.json`), 'utf8')
      ),
    ])
  ) as Pick<Messages, (typeof PARTS)[number]>;
const ru = messagesOf('ru');
const own = ru.catalog.ownVariants;

const shots = process.env.OWN_VARIANTS_E2E_SHOTS;
const videos = process.env.OWN_VARIANTS_E2E_VIDEO;

// The pictures of the products are drawn here, plain objects: only the avatar of a profile has a
// face. No file and no outside address stands behind them, the browser is answered by the test.
// An `.svg` address is shown as it is: next/image does not send it to the optimizer.
const leaf = '<path d="M33 14q4-10 16-9-3 11-16 9z" fill="#4c9a2a"/>';
const round = (fill: string, cx: number, cy: number, r: number) =>
  `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
const DRAWINGS = {
  grapes:
    leaf +
    [
      [22, 22],
      [34, 22],
      [46, 22],
      [28, 33],
      [40, 33],
      [34, 44],
      [23, 32],
      [45, 32],
      [34, 55],
    ]
      .map(([x, y]) => round('#7b4397', x, y, 7))
      .join(''),
  apple:
    '<path d="M32 18c8-7 24-2 24 14 0 14-10 28-17 28-3 0-4-2-7-2s-4 2-7 2C18 60 8 46 8 32c0-16 16-21 24-14z" fill="#d63a2f"/>' +
    leaf,
  avocado:
    '<path d="M32 4c9 0 11 12 15 21 7 9 9 13 9 20a24 17 0 0 1-48 0c0-7 2-11 9-20 4-9 6-21 15-21z" fill="#35682d"/>' +
    '<path d="M32 10c6 0 8 11 11 18 6 8 8 11 8 17a19 13 0 0 1-38 0c0-6 2-9 8-17 3-7 5-18 11-18z" fill="#d8e59a"/>' +
    round('#7a4a24', 32, 43, 9),
  orange: round('#f28c18', 32, 36, 25) + leaf,
  strawberry:
    '<path d="M32 62C18 52 8 38 10 26c2-10 14-12 22-8 8-4 20-2 22 8 2 12-8 26-22 36z" fill="#d6273b"/>' +
    '<path d="M16 16l12 2 4-12 4 12 12-2-10 9H26z" fill="#4c9a2a"/>' +
    [
      [22, 30],
      [42, 30],
      [32, 38],
      [25, 45],
      [39, 45],
      [32, 52],
    ]
      .map(([x, y]) => round('#ffd86b', x, y, 1.5))
      .join(''),
  carrot:
    '<path d="M20 22q12-8 24 0L32 62z" fill="#f07c1f"/>' +
    '<path d="M32 20L20 6l10 6 2-10 2 10 10-6z" fill="#4c9a2a"/>',
  broccoli:
    '<path d="M27 34h10l4 26H23z" fill="#8fb75a"/>' +
    [
      [20, 30],
      [32, 20],
      [44, 30],
      [32, 32],
    ]
      .map(([x, y]) => round('#2f7d32', x, y, 12))
      .join(''),
  milk:
    '<path d="M18 22l8-14h12l8 14v40H18z" fill="#eef4fb" stroke="#4a78b5" stroke-width="2"/>' +
    '<path d="M18 34h28v16H18z" fill="#4a78b5"/>',
  cheese:
    '<path d="M6 36l40-22 12 22v20H6z" fill="#f4bc2c"/><path d="M6 36h52v20H6z" fill="#fbd45c"/>' +
    [
      [18, 46],
      [36, 50],
      [48, 43],
    ]
      .map(([x, y]) => round('#d99a14', x, y, 4))
      .join(''),
  egg: '<path d="M32 6c12 0 22 20 22 34a22 20 0 0 1-44 0C10 26 20 6 32 6z" fill="#ecd3ae" stroke="#b8905c" stroke-width="2"/>',
  croissant:
    '<path d="M4 46c4-18 16-30 28-30s24 12 28 30c-8 4-13 0-14-6-8-7-20-7-28 0-1 6-6 10-14 6z" fill="#d68a32"/>' +
    '<path d="M22 20l-4 18M32 16v19M42 20l4 18" stroke="#9c5a17" stroke-width="3" fill="none"/>',
};
const PICTURES = '/test-drawings/';
const picture = (name: keyof typeof DRAWINGS) => `${PICTURES}${name}.svg`;
const isPicture = (url: URL) => url.pathname.startsWith(PICTURES);

/** Answers for the drawings; a context without it shows the placeholder of the site. */
const drawPictures = (context: BrowserContext) =>
  context.route(isPicture, (route) => {
    const name = path.basename(new URL(route.request().url()).pathname, '.svg');
    const drawing = DRAWINGS[name as keyof typeof DRAWINGS];
    if (!drawing) return route.fulfill({ status: 404 });
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">${drawing}</svg>`,
    });
  });

/** The picture on the card is the drawing and it has loaded, not the placeholder. */
async function expectDrawn(page: Page, productId: string, name: keyof typeof DRAWINGS) {
  const image = card(page, productId).locator('img');
  // next/image writes the address back as a full one.
  await expect(image).toHaveAttribute('src', new RegExp(`${picture(name)}$`));
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
}
const LONG = {
  name: 'Таблетки для посудомоечной машины',
  nameEn: 'Dishwasher detergent tablets',
  nameEs: 'Pastillas para lavavajillas automático',
};
const PRODUCTS = [
  { name: 'Виноград', nameEn: 'Grapes', nameEs: 'Uvas', imageUrl: picture('grapes') },
  { ...LONG, imageUrl: null },
  { name: 'Яблоко', nameEn: 'Apple', nameEs: 'Manzana', imageUrl: picture('apple') },
  { name: 'Авокадо', nameEn: 'Avocado', nameEs: 'Aguacate', imageUrl: picture('avocado') },
  { name: 'Апельсин', nameEn: 'Orange', nameEs: 'Naranja', imageUrl: picture('orange') },
  { name: 'Клубника', nameEn: 'Strawberry', nameEs: 'Fresa', imageUrl: picture('strawberry') },
  { name: 'Морковь', nameEn: 'Carrot', nameEs: 'Zanahoria', imageUrl: picture('carrot') },
  { name: 'Брокколи', nameEn: 'Broccoli', nameEs: 'Brócoli', imageUrl: picture('broccoli') },
  { name: 'Молоко', nameEn: 'Milk', nameEs: 'Leche', imageUrl: picture('milk') },
  { name: 'Сыр', nameEn: 'Cheese', nameEs: 'Queso', imageUrl: picture('cheese') },
  { name: 'Яйца', nameEn: 'Eggs', nameEs: 'Huevos', imageUrl: picture('egg') },
  { name: 'Круассан', nameEn: 'Croissant', nameEs: 'Cruasán', imageUrl: picture('croissant') },
  ...Array.from({ length: 12 }, (_, index) => ({
    name: `Овощ ${index + 1}`,
    nameEn: `Vegetable ${index + 1}`,
    nameEs: `Verdura ${index + 1}`,
    imageUrl: null,
  })),
];
const SHARED_VARIANT = { name: 'Кишмиш', nameEn: 'Sultana', nameEs: 'Sultanina' };
const LONG_VARIANT = {
  name: 'Экологичные большие',
  nameEn: 'Ecological large pack',
  nameEs: 'Ecológicas paquete grande',
};

type Shop = { categoryId: string; grapes: string; long: string };
type Shopper = { id: string; email: string; listId: string; address: string };

const test = base.extend<{ shopper: Shopper }, { db: PrismaClient; shop: Shop }>({
  db: [
    async ({}, use) => {
      const db = new PrismaClient({
        adapter: createPrismaPgAdapter(
          disposableDatabaseUrl(OWN_VARIANTS_DB_ENV, process.env[OWN_VARIANTS_DB_ENV])
        ),
      });
      await use(db);
      await db.$disconnect();
    },
    { scope: 'worker' },
  ],
  shop: [
    async ({ db }, use) => {
      // One worker fills the catalogue, the others wait for it.
      await db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1980)`;
          if ((await tx.category.count()) > 0) return;
          await tx.category.create({
            data: {
              name: 'Продукты',
              nameEn: 'Groceries',
              nameEs: 'Comestibles',
              emoji: '',
              order: 1,
              products: {
                create: PRODUCTS.map((product, index) => ({
                  ...product,
                  emoji: '',
                  isGlobal: true,
                  variants: {
                    create: [[SHARED_VARIANT], [LONG_VARIANT]][index]?.map((variant) => ({
                      ...variant,
                      emoji: '',
                    })),
                  },
                })),
              },
            },
          });
        },
        { timeout: 20_000 }
      );
      const products = await db.product.findMany({
        where: { isGlobal: true, name: { in: ['Виноград', LONG.name] } },
      });
      const idOf = (name: string) => products.find((product) => product.name === name)!.id;
      await use({
        categoryId: products[0].categoryId,
        grapes: idOf('Виноград'),
        long: idOf(LONG.name),
      });
    },
    { scope: 'worker' },
  ],
  context: async ({ browser, contextOptions, baseURL, viewport, isMobile }, use, info) => {
    const recorded = videos && info.title.startsWith('recorded:');
    const context = await browser.newContext({
      ...contextOptions,
      baseURL,
      locale: 'ru',
      ...(recorded && {
        recordVideo: {
          dir: path.join(videos, `${info.project.name}-${info.title.replace(/[^\p{L}]+/gu, '-')}`),
          size: viewport ?? undefined,
        },
      }),
    });
    await context.addCookies([{ name: LOCALE_COOKIE, value: 'ru', url: ON }]);
    // Nothing outside this machine.
    await context.route(
      (url) => ![ON, OFF].includes(url.origin) && url.protocol.startsWith('http'),
      (route) => route.abort()
    );
    await drawPictures(context);
    expect(isMobile ?? false).toBe(info.project.name.startsWith('phone'));
    await use(context);
    await context.close();
  },
  shopper: async ({ db, shop, context }, use) => {
    const person = await createPerson(db, 'Анна');
    const list = await db.list.create({
      data: { userId: person.id, name: 'Дом', isActive: true },
    });
    await signIn(context, person.email);
    await use({
      id: person.id,
      email: person.email,
      listId: list.id,
      address: `/categories/${shop.categoryId}/products?listId=${list.id}`,
    });
  },
});

async function signIn(context: BrowserContext, email: string) {
  // From an address of their own, as people do: the sign-ins of one address are limited.
  const digits = randomUUID().replace(/\D/g, '1');
  const headers = { 'x-forwarded-for': `198.18.${+digits.slice(0, 2)}.${+digits.slice(2, 4)}` };
  const { csrfToken } = await (await context.request.get('/api/auth/csrf')).json();
  const answer = await context.request.post('/api/auth/callback/credentials', {
    form: { csrfToken, email, password: PASSWORD, json: 'true' },
    headers,
  });
  expect(answer.ok()).toBe(true);
}

const isPhone = () => test.info().project.name.startsWith('phone');
const isWebKit = () => test.info().project.name.endsWith('webkit');
/** Safari on a Mac goes to the buttons with Option as well. */
const tabKey = () => (isWebKit() && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');

const card = (page: Page, productId: string) => page.locator(`[data-product-id="${productId}"]`);
/** The card with its chip, its star and its button "⋯". */
const tile = (page: Page, productId: string) => card(page, productId).locator('..');
const dots = (page: Page, name = 'Виноград', t = ru) =>
  page.getByRole('button', {
    name: t.catalog.ownVariants.menuButton.replace('{name}', name),
    exact: true,
  });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true });
const form = (page: Page, t = ru) => dialog(page, t.catalog.ownVariants.addVariant);
const nameField = (page: Page, t = ru) =>
  page.getByRole('textbox', { name: t.catalog.ownVariants.nameLabel });
const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', { name, exact: true });
const press = (target: Locator) => (isPhone() ? target.tap() : target.click());
const chip = (page: Page, productId: string) =>
  tile(page, productId).locator('button[aria-haspopup="dialog"]').first();

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(shots, `${test.info().project.name}-${name}.png`),
    animations: 'disabled',
  });
}

/** A real finger where the browser has one for tests; otherwise the events that a finger sends. */
async function finger(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (!isWebKit()) {
    const client = await page.context().newCDPSession(page);
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: (typeof start)[]) =>
      client.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    return {
      down: () => send('touchStart', [start]),
      move: (dy: number) => send('touchMove', [{ x: start.x, y: start.y + dy }]),
      up: () => send('touchEnd', []),
    };
  }
  const pointer = (type: string, dy = 0) =>
    target.evaluate(
      (element, { type, x, y }) =>
        element.dispatchEvent(
          new PointerEvent(type, {
            pointerType: 'touch',
            isPrimary: true,
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
          })
        ),
      { type, x: start.x, y: start.y + dy }
    );
  return {
    down: () => pointer('pointerdown'),
    move: (dy: number) => pointer('pointermove', dy),
    up: async () => {
      await pointer('pointerup');
      // The rule of the browser: a `touchend` nobody has stopped becomes a click.
      await target.evaluate((element) => {
        const end = new Event('touchend', { bubbles: true, cancelable: true });
        if (element.dispatchEvent(end)) (element as HTMLElement).click();
      });
    },
  };
}

async function longPress(page: Page, target: Locator) {
  const { down, up } = await finger(page, target);
  await down();
  await page.waitForTimeout(700);
  await expect(page.getByRole('dialog')).toBeVisible();
  await up();
}

/** The variants that the server keeps for this person. */
const variantsOf = (db: PrismaClient, userId: string) =>
  db.productVariant.findMany({ where: { createdById: userId }, orderBy: { createdAt: 'asc' } });

const makeVariant = (db: PrismaClient, userId: string, productId: string, name: string) =>
  db.productVariant.create({
    data: { name, nameEn: name, emoji: '', productId, createdById: userId },
  });

const expectFocusInside = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')))
    .toBe(true);

async function openForm(page: Page, productId: string, name = 'Виноград') {
  if (isPhone()) await longPress(page, card(page, productId));
  else await dots(page, name).click();
  await press(button(page.getByRole('dialog'), own.addVariant));
  await expect(nameField(page)).toBeFocused();
}

/** Saves the name that is typed, over whatever is similar to it. */
async function save(page: Page) {
  const submit = form(page).locator('button[type="submit"]');
  await expect(submit).toBeEnabled();
  await press(submit);
}
const created = (name: string, product = 'Виноград') =>
  own.created.replace('{name}', name).replace('{product}', product);

test('recorded: the form «Добавить товар» makes an own variant', async ({
  page,
  db,
  shopper,
  shop,
}) => {
  await page.goto(shopper.address);
  await expectDrawn(page, shop.grapes, 'grapes');
  const add = page.getByRole('button', { name: ru.catalog.products.addOwn });
  await press(add);
  const modal = dialog(page, ru.catalog.addProduct.title);
  // The form of today comes first.
  await expect(button(modal, own.kindProduct)).toHaveAttribute('aria-pressed', 'true');
  await expect(modal.getByLabel(own.parentLabel)).toHaveCount(0);
  await shoot(page, 'ru-form-1-product');
  await press(button(modal, own.kindVariant));
  await modal.getByLabel(own.parentLabel).fill('виногр');
  await expect(modal.getByText(own.parentChoose)).toBeVisible();
  await shoot(page, 'ru-form-2-parent');
  await press(modal.getByRole('listitem').getByRole('button', { name: 'Виноград' }).first());
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(form(page).getByText(own.onlyYou)).toBeVisible();
  await nameField(page).fill('Белый виноград');
  await shoot(page, 'ru-form-3-name');
  await save(page);
  await expect(page.getByText(created('Белый виноград'))).toBeVisible();
  await expectFocusInside(page);
  await shoot(page, 'ru-form-4-created');
  await press(button(form(page), own.addToList));
  await expect(
    form(page).getByText(own.added.replace('{name}', 'Виноград (Белый виноград)'))
  ).toBeVisible();
  await press(button(form(page), own.done));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(add).toBeFocused();

  const [variant, ...more] = await variantsOf(db, shopper.id);
  expect(more).toEqual([]);
  expect(variant).toMatchObject({ name: 'Белый виноград', productId: shop.grapes });
  expect(await db.item.findMany({ where: { listId: shopper.listId } })).toMatchObject([
    { productId: shop.grapes, variantId: variant.id },
  ]);
});

test('recorded: a long press opens the same form', async ({ page, db, shopper, shop }) => {
  test.skip(!isPhone(), 'A finger');
  await page.goto(shopper.address);
  const target = card(page, shop.grapes);
  await expect(target).toBeVisible();
  await page.evaluate(() => {
    const seen: boolean[] = [];
    Object.assign(window, { seen });
    window.addEventListener('contextmenu', (event) => seen.push(event.defaultPrevented));
  });
  await longPress(page, target);
  const menu = dialog(page, 'Виноград');
  await expect(menu).toBeVisible();
  await expectFocusInside(page);
  // The finger is lifted over the open window: nothing is pressed, nothing is selected.
  await page.waitForTimeout(400);
  await expect(menu).toBeVisible();
  await expect(
    page.getByText(ru.catalog.selectionBar.selected.replace('{count}', '1'))
  ).toHaveCount(0);
  expect(await page.evaluate(() => String(getSelection()))).toBe('');
  const menus = await page.evaluate(() => (window as unknown as { seen: boolean[] }).seen);
  expect(menus.every(Boolean), 'the menu of the browser stays closed').toBe(true);
  await shoot(page, 'ru-hold-1-menu');

  await button(menu, ru.common.cancel).tap();
  await expect(target).toBeFocused();
  await longPress(page, target);
  await button(menu, own.addVariant).tap();
  await expect(nameField(page)).toBeFocused();
  await nameField(page).fill('Белый виноград');
  await save(page);
  await expect(page.getByText(created('Белый виноград'))).toBeVisible();
  await button(form(page), own.done).tap();
  await expect(target).toBeFocused();
  await expect(chip(page, shop.grapes)).toHaveText(
    ru.catalog.shared.variantsButton.replace('{count}', '2')
  );
  expect(await variantsOf(db, shopper.id)).toHaveLength(1);

  // The star of the same menu.
  await longPress(page, target);
  await button(menu, ru.catalog.shared.addFavorite).tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(tile(page, shop.grapes).getByTitle(ru.catalog.shared.removeFavorite)).toBeVisible();
  await expect.poll(() => db.favorite.count({ where: { userId: shopper.id } })).toBe(1);
});

test('recorded: «⋯» with the keyboard alone', async ({ page, db, shopper, shop }) => {
  await page.goto(shopper.address);
  await expect(card(page, shop.grapes)).toBeVisible();
  await page.waitForLoadState('networkidle');
  const tab = async (target: Locator) => {
    for (let step = 0; step < 12; step += 1) {
      if (await target.evaluate((element) => element === document.activeElement)) return;
      await page.keyboard.press(tabKey());
      if (await page.getByRole('dialog').count()) await expectFocusInside(page);
    }
    await expect(target).toBeFocused();
  };
  await card(page, shop.grapes).focus();
  await tab(dots(page));
  await expect(dots(page)).toHaveCSS('opacity', '1');
  await shoot(page, 'ru-keys-1-dots');
  await page.keyboard.press('Enter');
  const menu = dialog(page, 'Виноград');
  await expect(menu).toBeVisible();
  await tab(button(menu, own.addVariant));
  await shoot(page, 'ru-keys-2-menu');
  // Escape returns to the button.
  await page.keyboard.press('Escape');
  await expect(dots(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await tab(button(menu, own.addVariant));
  await page.keyboard.press('Enter');
  await expect(nameField(page)).toBeFocused();
  await page.keyboard.type('Белый виноград');
  await expect(form(page).locator('button[type="submit"]')).toBeEnabled();
  await page.keyboard.press('Enter');
  await expect(page.getByText(created('Белый виноград'))).toBeVisible();
  await tab(button(form(page), own.addToList));
  await page.keyboard.press('Enter');
  await expect(
    form(page).getByText(own.added.replace('{name}', 'Виноград (Белый виноград)'))
  ).toBeVisible();
  await expectFocusInside(page);
  await tab(button(form(page), own.done));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(dots(page)).toBeFocused();
  expect(await variantsOf(db, shopper.id)).toMatchObject([{ name: 'Белый виноград' }]);
  expect(await db.item.count({ where: { listId: shopper.listId } })).toBe(1);
});

test('recorded: bought, starred, renamed and deleted, without a reload', async ({
  page,
  db,
  shopper,
  shop,
}) => {
  const variant = await makeVariant(db, shopper.id, shop.grapes, 'Белый виноград');
  await page.goto(shopper.address);
  let loads = 0;
  page.on('load', () => (loads += 1));
  // The bottom navigation; on a wide screen it is hidden, and its links still change the page.
  const nav = (href: string) =>
    page.locator(`nav a[href="${href}"]`).evaluate((link) => (link as HTMLElement).click());
  const openCategory = async () => {
    await nav('/categories');
    await press(page.locator(`a[href*="/${shop.categoryId}/products"]`));
    await expect(card(page, shop.grapes)).toBeVisible();
  };
  const openFavorites = async () => {
    await nav('/categories/favorites');
    await expect(page.getByRole('heading', { name: ru.catalog.favoritesPage.title })).toBeVisible();
  };
  const hint = async (name: string, count: number) => {
    await nav('/categories');
    const field = page.getByPlaceholder(ru.catalog.search.placeholder);
    await field.fill('');
    await field.fill('виноград');
    await expect(page.getByRole('button', { name: /Виноград/ }).first()).toBeVisible();
    await expect(page.getByRole('button').filter({ hasText: name })).toHaveCount(count);
    // The hints lie over the categories.
    await field.fill('');
  };
  const menu = dialog(page, ru.catalog.shared.variantsTitle.replace('{name}', 'Виноград'));

  // Starred and picked in the present menu of the variants.
  await press(chip(page, shop.grapes));
  const mine = menu.getByTestId('variant-card').filter({ hasText: 'Белый виноград' });
  await press(mine.locator('..').getByTitle(ru.catalog.shared.addFavorite));
  await expect(mine.locator('..').getByTitle(ru.catalog.shared.removeFavorite)).toBeVisible();
  await shoot(page, 'ru-life-1-variants');
  await press(mine);
  await expect(chip(page, shop.grapes)).toHaveText('Белый виноград');
  await press(button(page, ru.catalog.selectionBar.add));
  await expect(page).toHaveURL(new RegExp(`/lists/${shopper.listId}$`));
  const row = page.getByTestId('shopping-item');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Белый виноград');
  await shoot(page, 'ru-life-2-list');
  await openFavorites();
  await expect(page.getByRole('main').getByText('Белый виноград')).toBeVisible();
  await shoot(page, 'ru-life-3-favorites');

  // The purchase, and the history of it.
  await nav('/lists');
  await press(page.locator(`a[href*="/lists/${shopper.listId}"]`).first());
  await press(row.locator('[aria-pressed="false"]').first());
  await expect(row.locator('[aria-pressed="true"]').first()).toBeVisible();
  await press(button(page, ru.lists.listPage.completePurchase));
  await expect(page).toHaveURL(/\/history/);
  const openPurchase = () => press(page.getByRole('main').getByRole('button', { name: /^Дом/ }));
  await openPurchase();
  await expect(page.getByRole('main').getByText('Белый виноград').first()).toBeVisible();
  await shoot(page, 'ru-life-4-history');
  const [snapshot] = await db.listHistory.findMany({
    where: { userId: shopper.id },
    include: { items: true },
  });
  expect(snapshot.items).toMatchObject([{ variantId: variant.id }]);
  await hint('Белый виноград', 1);

  // Renamed: the same form, and every place has the new name.
  await db.item.create({
    data: {
      listId: (await db.list.findFirstOrThrow({ where: { userId: shopper.id, isActive: true } }))
        .id,
      productId: shop.grapes,
      variantId: variant.id,
    },
  });
  await openCategory();
  await press(chip(page, shop.grapes));
  await press(button(menu, own.renameNamed.replace('{name}', 'Белый виноград')));
  await expect(nameField(page)).toHaveValue('Белый виноград');
  await nameField(page).fill('Мускат');
  const submit = dialog(page, own.renameTitle).locator('button[type="submit"]');
  await expect(submit).toBeEnabled();
  await shoot(page, 'ru-life-5-rename');
  await press(submit);
  await expect(page.getByText(own.renamed.replace('{name}', 'Мускат'))).toBeVisible();
  await press(button(dialog(page, own.renameTitle), own.done));
  await expect(chip(page, shop.grapes)).toBeFocused();
  await press(chip(page, shop.grapes));
  await expect(menu.getByTestId('variant-card').filter({ hasText: 'Мускат' })).toBeVisible();
  await expect(menu.getByText('Белый виноград')).toHaveCount(0);
  await press(button(menu, ru.common.cancel));
  await openFavorites();
  await expect(page.getByRole('main').getByText('Мускат')).toBeVisible();
  await expect(page.getByRole('main').getByText('Белый виноград')).toHaveCount(0);
  await hint('Мускат', 1);
  const { listId } = (await db.item.findFirstOrThrow({ where: { variantId: variant.id } }))!;
  const openList = async () => {
    await nav('/lists');
    await press(page.locator(`a[href*="/lists/${listId}"]`).first());
    await expect(row).toHaveCount(1);
  };
  await openList();
  await expect(row).toContainText('Мускат');

  // Deleted: the row stays as the plain product, the star has gone, the history keeps the name.
  await openCategory();
  await press(chip(page, shop.grapes));
  await press(button(menu, own.deleteNamed.replace('{name}', 'Мускат')));
  const question = dialog(page, own.deleteTitle);
  await expect(question).toContainText('Мускат');
  await shoot(page, 'ru-life-6-delete');
  await press(button(question, ru.common.delete));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(chip(page, shop.grapes)).toBeFocused();
  await expect(chip(page, shop.grapes)).toHaveText(
    ru.catalog.shared.variantsButton.replace('{count}', '1')
  );
  await openFavorites();
  await expect(page.getByText(ru.catalog.favoritesPage.emptyTitle)).toBeVisible();
  await hint('Мускат', 0);
  await openList();
  await expect(row).toContainText('Виноград');
  await expect(row).not.toContainText('Мускат');
  await nav('/history');
  await openPurchase();
  await expect(page.getByRole('main').getByText('Белый виноград').first()).toBeVisible();
  expect(await variantsOf(db, shopper.id)).toEqual([]);
  expect(loads).toBe(0);
});

test('a name that is taken, and similar cards that must be rejected one by one', async ({
  page,
  db,
  shopper,
  shop,
}) => {
  await makeVariant(db, shopper.id, shop.grapes, 'Белый виноград');
  await makeVariant(db, shopper.id, shop.grapes, 'Дамский пальчик');
  await page.goto(shopper.address);
  await openForm(page, shop.grapes);
  const field = nameField(page);
  const submit = form(page).locator('button[type="submit"]');

  await field.fill('белый  ВИНОГРАД');
  await expect(form(page).getByText(own.taken)).toBeVisible();
  await expect(submit).toHaveCount(0);
  await shoot(page, 'ru-refusal-taken');

  await field.fill('Дамский');
  await expect(form(page).getByText(own.similar)).toBeVisible();
  await expect(submit).toHaveText(own.notThis);
  await shoot(page, 'ru-refusal-similar');
  // Another window of the same person has added one more meanwhile: the press asks again.
  await makeVariant(db, shopper.id, shop.grapes, 'Дамский розовый');
  await press(submit);
  await expect(form(page).getByText(own.similarAgain)).toBeVisible();
  await expect(form(page).getByText('Дамский розовый')).toBeVisible();
  await expect(field).toHaveValue('Дамский');
  await expectFocusInside(page);
  expect(await variantsOf(db, shopper.id)).toHaveLength(3);
  await press(submit);
  await expect(page.getByText(created('Дамский'))).toBeVisible();
  expect(await variantsOf(db, shopper.id)).toHaveLength(4);
});

test('a failed search is no "nothing found"', async ({ page, shopper, shop }) => {
  await page.goto(shopper.address);
  await openForm(page, shop.grapes);
  await page.route('**/api/search?**', (route) => route.fulfill({ status: 500, body: '{}' }));
  await nameField(page).fill('Белый виноград');
  await expect(form(page).getByText(ru.catalog.shared.searchFailed)).toBeVisible();
  await expect(form(page).locator('button[type="submit"]')).toHaveCount(0);
  await shoot(page, 'ru-refusal-search');
  // Enter in the field is no way around the closed button.
  const writes: string[] = [];
  page.on('request', (request) => request.method() === 'POST' && writes.push(request.url()));
  await nameField(page).press('Enter');
  await expect(nameField(page)).toHaveValue('Белый виноград');
  await page.unroute('**/api/search?**');
  await press(button(form(page), ru.catalog.shared.searchRetry));
  await expect(form(page).locator('button[type="submit"]')).toBeEnabled();
  expect(writes.filter((url) => url.includes('/variants'))).toEqual([]);
});

test('too many saves, a busy product and a lost network keep the name', async ({
  page,
  db,
  shopper,
  shop,
}) => {
  // A product of this person alone: its lock stops nobody else.
  const product = await db.product.create({
    data: {
      name: 'Чай',
      nameEn: 'Чай',
      emoji: '',
      isGlobal: false,
      categoryId: shop.categoryId,
      createdById: shopper.id,
    },
  });
  await page.goto(shopper.address);
  await openForm(page, product.id, 'Чай');
  const field = nameField(page);
  const alert = form(page).getByRole('alert');

  // The request never leaves.
  await field.fill('Мятный');
  await page.route('**/variants', (route) => route.abort());
  await save(page);
  await expect(alert).toHaveText(own.noAnswer);
  await expect(field).toHaveValue('Мятный');
  await shoot(page, 'ru-refusal-network');
  await page.unroute('**/variants');

  // Another write holds the product: the same press succeeds after it.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holder = db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${product.id} FOR UPDATE`;
      locked();
      await held;
    },
    { timeout: 30_000 }
  );
  await isLocked;
  await save(page);
  await expect(alert).toHaveText(ru.api.ownVariants.busy);
  await expect(field).toHaveValue('Мятный');
  release();
  await holder;
  await save(page);
  await expect(page.getByText(created('Мятный', 'Чай'))).toBeVisible();
  await press(button(form(page), own.done));

  // The server has saved, and the answer is lost: the hints say that the name is there now.
  await openForm(page, product.id, 'Чай');
  await field.fill('Ройбуш');
  await page.route('**/variants', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await save(page);
  await expect(alert).toHaveText(own.noAnswer);
  await expect(field).toHaveValue('Ройбуш');
  await expect(form(page).getByText(own.taken)).toBeVisible();
  await page.unroute('**/variants');
  expect(await variantsOf(db, shopper.id)).toHaveLength(2);

  // Twenty saves an hour.
  const [variant] = await variantsOf(db, shopper.id);
  for (let turn = 0; turn < 30; turn += 1) {
    const answer = await page.request.patch(`/api/products/${product.id}/variants/${variant.id}`, {
      data: { name: turn % 2 ? 'Мятный' : 'Каркаде' },
    });
    if (answer.status() === 429) break;
    expect(answer.status()).toBe(200);
  }
  await field.fill('Улун');
  await save(page);
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveText(own.noAnswer);
  await expect(field).toHaveValue('Улун');
  await shoot(page, 'ru-refusal-too-many');
  expect(await variantsOf(db, shopper.id)).toHaveLength(2);
});

test('a double press makes one variant', async ({ page, db, shopper, shop }) => {
  await page.goto(shopper.address);
  await openForm(page, shop.grapes);
  await nameField(page).fill('Белый виноград');
  let sent = 0;
  await page.route('**/variants', async (route) => {
    sent += 1;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  const submit = form(page).locator('button[type="submit"]');
  await expect(submit).toBeEnabled();
  await submit.dblclick();
  await expect(page.getByText(created('Белый виноград'))).toBeVisible();
  expect(sent).toBe(1);
  expect(await variantsOf(db, shopper.id)).toHaveLength(1);
});

test('the product or the variant has gone meanwhile', async ({ page, db, shopper, shop }) => {
  const product = await db.product.create({
    data: {
      name: 'Чай',
      nameEn: 'Чай',
      emoji: '',
      isGlobal: false,
      categoryId: shop.categoryId,
      createdById: shopper.id,
    },
  });
  const variant = await makeVariant(db, shopper.id, shop.grapes, 'Белый виноград');
  await page.goto(shopper.address);
  await press(chip(page, shop.grapes));
  await press(
    button(page.getByRole('dialog'), own.renameNamed.replace('{name}', 'Белый виноград'))
  );
  await nameField(page).fill('Мускат');
  await db.productVariant.delete({ where: { id: variant.id } });
  const rename = dialog(page, own.renameTitle);
  await expect(rename.locator('button[type="submit"]')).toBeEnabled();
  await press(rename.locator('button[type="submit"]'));
  await expect(rename.getByRole('alert')).toHaveText(own.gone);
  await expect(nameField(page)).toHaveValue('Мускат');
  await press(button(rename, ru.common.cancel));
  await expect(chip(page, shop.grapes)).toHaveText(
    ru.catalog.shared.variantsButton.replace('{count}', '1')
  );

  await openForm(page, product.id, 'Чай');
  await nameField(page).fill('Мятный');
  await db.product.delete({ where: { id: product.id } });
  await save(page);
  await expect(form(page).getByRole('alert')).toHaveText(own.gone);
  await expect(nameField(page)).toHaveValue('Мятный');
  await shoot(page, 'ru-refusal-gone');
  await press(button(form(page), ru.common.cancel));
  await expect(card(page, product.id)).toHaveCount(0);
  // Its card has gone; the focus does not fall to the top of the page.
  await expect(page.getByRole('button', { name: ru.catalog.products.addOwn })).toBeFocused();
});

test('the switch goes off while the form is open', async ({ page, db, shopper, shop }) => {
  await page.goto(shopper.address);
  await openForm(page, shop.grapes);
  await nameField(page).fill('Белый виноград');
  await expect(form(page).locator('button[type="submit"]')).toBeEnabled();
  // From now on the page talks to the server that has the switch off.
  await page.route(`${ON}/**`, async (route) => {
    // The drawings are the test's own: the server with the switch off does not have them either.
    if (isPicture(new URL(route.request().url()))) return route.fallback();
    const url = route.request().url().replace(ON, OFF);
    await route.fulfill({ response: await route.fetch({ url }) });
  });
  await save(page);
  await expect(form(page).getByRole('alert')).toHaveText(own.gone);
  await expect(nameField(page)).toHaveValue('Белый виноград');
  await press(button(form(page), ru.common.cancel));
  await expect(dots(page)).toHaveCount(0);
  await expect(card(page, shop.grapes)).toBeVisible();
  expect(await variantsOf(db, shopper.id)).toEqual([]);
});

test('scrolling and tapping work as before', async ({ page, shopper, shop }) => {
  test.skip(!isPhone(), 'A finger');
  await page.goto(shopper.address);
  const target = card(page, shop.grapes);
  await expect(target).toBeVisible();
  await page.waitForLoadState('networkidle');
  const selected = page.getByText(ru.catalog.selectionBar.selected.replace('{count}', '1'));

  // A finger that starts on a card and stays on the screen for longer than a long press.
  const { down, move, up } = await finger(page, target);
  await down();
  for (let dy = -15; dy >= -240; dy -= 15) await move(dy);
  await page.waitForTimeout(700);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  if (!isWebKit()) {
    await up();
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(100);
    await page.waitForTimeout(400);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(selected).toHaveCount(0);
  }

  await target.tap();
  await expect(selected).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await target.tap();
  await expect(selected).toHaveCount(0);
  // The place of the hidden button "⋯" belongs to the card.
  await target.tap({ position: { x: 12, y: 12 } });
  await expect(selected).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('nobody else has the entries', async ({
  page,
  db,
  shopper,
  shop,
  browser,
  contextOptions,
}) => {
  const variant = await makeVariant(db, shopper.id, shop.grapes, 'Белый виноград');
  const entries = (where: Page) =>
    where.locator(`button[aria-label^="${own.menuButton.split('{')[0]}"]`);
  const expectClosed = async (where: Page) => {
    await expect(card(where, shop.grapes)).toBeVisible();
    await where.waitForLoadState('networkidle');
    await expect(entries(where)).toHaveCount(0);
    if (isPhone()) {
      const { down, up } = await finger(where, card(where, shop.grapes));
      await down();
      await where.waitForTimeout(700);
      await expect(where.getByRole('dialog')).toHaveCount(0);
      await up();
    }
  };
  await page.goto(shopper.address);
  await expect(entries(page)).toHaveCount(PRODUCTS.length);

  // The switch is off: the variant is shown, bought and deleted, but not renamed.
  await page.goto(OFF + shopper.address);
  await expectClosed(page);
  await page.goto(OFF + shopper.address);
  await press(page.getByRole('button', { name: ru.catalog.products.addOwn }));
  await expect(dialog(page, ru.catalog.addProduct.title)).toBeVisible();
  await expect(page.getByText(own.kindVariant)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await press(chip(page, shop.grapes));
  const menu = page.getByRole('dialog');
  await expect(menu.getByTestId('variant-card')).toHaveCount(2);
  await expect(menu.getByText(own.rename, { exact: true })).toHaveCount(0);
  await shoot(page, 'ru-off-variants');
  await press(menu.getByTestId('variant-card').filter({ hasText: 'Белый виноград' }));
  await press(button(page, ru.catalog.selectionBar.add));
  await expect(page.getByTestId('shopping-item')).toContainText('Белый виноград');

  // A family list knows nothing of it: neither the card nor its count, nor a menu.
  const family = await db.family.create({ data: { name: 'Дом у реки' } });
  await db.familyMember.create({ data: { familyId: family.id, userId: shopper.id } });
  const list = await db.familyList.create({
    data: { familyId: family.id, authorId: shopper.id, name: 'Общий' },
  });
  await page.goto(`/categories/${shop.categoryId}/products?familyListId=${list.id}`);
  await expectClosed(page);
  await expect(chip(page, shop.grapes)).toHaveText(
    ru.catalog.shared.variantsButton.replace('{count}', '1')
  );
  await page.reload();
  await press(chip(page, shop.grapes));
  await expect(menu.getByTestId('variant-card')).toHaveCount(1);
  await page.keyboard.press('Escape');

  await page.goto(OFF + shopper.address);
  await press(chip(page, shop.grapes));
  await press(button(menu, own.deleteNamed.replace('{name}', 'Белый виноград')));
  await press(button(dialog(page, own.deleteTitle), ru.common.delete));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await db.productVariant.count({ where: { id: variant.id } })).toBe(0);

  // A visitor, and a guest.
  const other = await browser.newContext({ ...contextOptions, baseURL: ON, locale: 'ru' });
  await other.addCookies([{ name: LOCALE_COOKIE, value: 'ru', url: ON }]);
  await drawPictures(other);
  const visitor = await other.newPage();
  await visitor.goto(`/categories/${shop.categoryId}/products`);
  await expectClosed(visitor);
  await visitor.goto('/');
  await press(button(visitor.getByRole('main'), ru.home.actions.start));
  await expect(visitor).toHaveURL(/\/categories$/);
  await visitor.goto(`/categories/${shop.categoryId}/products`);
  await expect(tile(visitor, shop.grapes).getByTitle(ru.catalog.shared.addFavorite)).toBeVisible();
  await expectDrawn(visitor, shop.grapes, 'grapes');
  await expectClosed(visitor);
  await other.close();
});

type Box = { left: number; top: number; right: number; bottom: number };
const boxOf = (target: Locator) =>
  target.evaluate((element): Box => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  });

/** What `master` has too, so it keeps its size: nothing else is left out of the measurement. */
const AS_ON_MASTER = {
  'the card of a shared variant': '[data-e2e-shared] > [data-testid="variant-card"]',
  'the star of a shared variant': '[data-e2e-shared] > button[title]',
  'the «×» of the variants and of a new product': '.modal-header > button[aria-label]',
  'the form of a new product': '[role="group"] ~ * form, div:has(> [role="group"]) ~ form *',
};

/**
 * Presses that miss: every link, button and field of the window must be at least 44x44, and the
 * points along its edges must belong to it and to nothing else.
 */
async function pressProblems(page: Page, state: string) {
  const { problems, sizes } = await page.getByRole('dialog').evaluate(
    (root, { left, shared }) => {
      for (const one of root.querySelectorAll('[data-testid="variant-card"]')) {
        if (shared.some((name) => one.textContent?.includes(name)))
          one.parentElement!.setAttribute('data-e2e-shared', '');
      }
      const problems: string[] = [];
      const sizes: { name: string; width: number; height: number }[] = [];
      const nameOf = (node: Element) =>
        `<${node.tagName.toLowerCase()}> ${node.getAttribute('aria-label') ?? node.getAttribute('title') ?? node.textContent?.trim()}`;
      const controls = [
        ...root.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea'),
      ].filter((node) => node.checkVisibility() && !left.some((one) => node.matches(one)));
      /** Scrolls the window until this place of the node is in sight, and says where it is. */
      const show = (node: Element, place: () => [number, number]) => {
        for (let one = node.parentElement; one; one = one.parentElement) {
          const { top, height } = one.getBoundingClientRect();
          one.scrollTop += place()[1] - (top + height / 2);
          if (one === root) break;
        }
        return place();
      };
      for (const node of controls) {
        const name = nameOf(node);
        const area = () => {
          const { left, right, top, bottom } = node.getBoundingClientRect();
          // A card has its star on the corner: its own area begins below the star.
          const star = node.matches('[data-testid="variant-card"]') && node.nextElementSibling;
          return { left, right, top: star ? star.getBoundingClientRect().bottom : top, bottom };
        };
        const box = area();
        const [width, height] = [box.right - box.left, box.bottom - box.top];
        sizes.push({ name, width, height });
        if (Math.min(width, height) < 43.9) problems.push(`${name} is ${width}x${height}`);
        for (const part of [1 / 3, 1 / 2, 2 / 3]) {
          for (const [across, down] of [
            [part, 0],
            [part, 1],
            [0, part],
            [1, part],
            [part, part],
          ]) {
            const [x, y] = show(node, () => {
              const { left, right, top, bottom } = area();
              return [left + 2 + (right - left - 4) * across, top + 2 + (bottom - top - 4) * down];
            });
            const hit = document.elementFromPoint(x, y);
            if (!hit || !node.contains(hit))
              problems.push(
                `${name}: the point ${across.toFixed(1)}, ${down.toFixed(1)} belongs to ${hit ? nameOf(hit) : 'nothing'}`
              );
          }
        }
      }
      // The stars take nothing from the cards: the middle and the name of each one choose it.
      for (const one of root.querySelectorAll<HTMLElement>('[data-testid="variant-card"]')) {
        one.scrollIntoView({ block: 'center' });
        const box = one.getBoundingClientRect();
        const points = [[box.left + box.width / 2, box.top + box.height / 2]];
        const text = one.querySelector('span[lang]')!;
        const seen = text.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(text);
        for (const line of range.getClientRects()) {
          if (line.top + line.height / 2 > seen.bottom) continue;
          const [from, to] = [Math.max(line.left, seen.left), Math.min(line.right, seen.right)];
          for (const part of [0.05, 0.5, 0.95])
            points.push([from + (to - from) * part, line.top + line.height / 2]);
        }
        for (const [x, y] of points) {
          if (x < box.left || x > box.right) continue;
          const hit = document.elementFromPoint(x, y);
          if (!hit || !one.contains(hit))
            problems.push(`${nameOf(one)}: a press goes to ${hit ? nameOf(hit) : 'nothing'}`);
        }
      }
      root.scrollTop = 0;
      for (const node of root.querySelectorAll('*')) node.scrollTop = 0;
      return { problems: [...new Set(problems)], sizes };
    },
    {
      left: Object.values(AS_ON_MASTER),
      shared: [...Object.values(SHARED_VARIANT), ...Object.values(LONG_VARIANT)],
    }
  );
  expect(sizes.length, state).toBeGreaterThan(0);
  if (shots) {
    mkdirSync(shots, { recursive: true });
    const project = test.info().project.name;
    appendFileSync(
      path.join(shots, 'press-areas.jsonl'),
      sizes.map((size) => JSON.stringify({ project, state, ...size }) + '\n').join('')
    );
  }
  return problems;
}

/**
 * What is cut or out of the screen in the open window. The cards of the variants cut a long name as
 * on `master`; below them an own variant has its whole name.
 */
const windowProblems = (page: Page) =>
  page.getByRole('dialog').evaluate((root) => {
    const problems: string[] = [];
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > width) problems.push('the page scrolls sideways');
    for (const node of [root, ...root.querySelectorAll<HTMLElement>('*')]) {
      if (node.parentElement?.closest('div:has(> [data-testid="variant-card"])')) continue;
      const box = node.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue;
      const name = `<${node.tagName.toLowerCase()}> ${(node.getAttribute('aria-label') ?? node.textContent ?? '').trim().slice(0, 40)}`;
      const { overflowX } = getComputedStyle(node);
      if (box.left < -0.5 || box.right > width + 0.5) problems.push(`${name}: out of the screen`);
      if (
        overflowX !== 'visible' &&
        node.scrollWidth > node.clientWidth + 1 &&
        node.tagName !== 'INPUT'
      )
        problems.push(
          `${name}: cut or scrolls sideways, ${node.scrollWidth} > ${node.clientWidth}`
        );
      if (node.matches('button') && node.scrollWidth > node.clientWidth + 1)
        problems.push(`${name}: the text is wider than the button`);
    }
    return problems;
  });

/** The words broken into scraps: more than once, or with fewer than four letters on one side. */
const scraps = (target: Locator) =>
  target.evaluate((element) => {
    const found: string[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      for (const { 0: word, index } of node.data.matchAll(/\p{L}+/gu)) {
        const pieces: string[] = [];
        let line = NaN;
        for (let at = 0; at < word.length; at++) {
          const range = document.createRange();
          range.setStart(node, index + at);
          range.setEnd(node, index + at + 1);
          const { top } = range.getBoundingClientRect();
          if (Math.abs(top - line) < 2) pieces[pieces.length - 1] += word[at];
          else pieces.push(word[at]);
          line = top;
        }
        if (pieces.length > 2 || (pieces.length > 1 && pieces.some(({ length }) => length < 4)))
          found.push(pieces.join('|'));
      }
    }
    return found;
  });

const TYPED = {
  ru: 'Долгие сверхдлительногополоскания',
  en: 'Slow extraordinarilylonglasting',
  es: 'Lentas extraordinariamentelargas',
};

/** What the button "⋯" of a product covers or misses on the page of the cards. */
const dotsProblems = (target: Locator) =>
  target.evaluate((dots) => {
    const problems: string[] = [];
    const own = dots.parentElement!;
    const box = dots.getBoundingClientRect();
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(dots);
    const ring =
      outlineStyle === 'none'
        ? 0
        : Math.max(3, parseFloat(outlineWidth)) + Math.max(0, parseFloat(outlineOffset));
    const meets = (other: DOMRect, more = 0) =>
      Math.min(box.right + more, other.right) - Math.max(box.left - more, other.left) > 0.5 &&
      Math.min(box.bottom + more, other.bottom) - Math.max(box.top - more, other.top) > 0.5;
    if (Math.min(box.width, box.height) < 43.9) problems.push(`is ${box.width}x${box.height}`);
    for (const one of document.querySelectorAll('[data-testid="product-card"]')) {
      const whose = one.parentElement === own ? 'its own' : `another card's`;
      for (const other of one.parentElement!.querySelectorAll(':scope > button')) {
        if (other === dots || (other === one && one.parentElement === own)) continue;
        // The other buttons "⋯" have places of their own; a hidden one takes no press.
        if (getComputedStyle(other).opacity === '0') continue;
        if (meets(other.getBoundingClientRect()))
          problems.push(`covers ${whose} ${other.getAttribute('title') ?? other.textContent}`);
      }
      for (const text of one.querySelectorAll('span[lang]')) {
        const seen = text.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(text);
        for (const line of range.getClientRects()) {
          const shown = new DOMRect(
            Math.max(line.left, seen.left),
            line.top,
            Math.min(line.right, seen.right) - Math.max(line.left, seen.left),
            line.height
          );
          if (line.top + line.height / 2 < seen.bottom && meets(shown, ring))
            problems.push(`covers ${whose} name ${text.textContent}`);
        }
      }
    }
    for (const part of [1 / 3, 1 / 2, 2 / 3]) {
      for (const [across, down] of [
        [part, 0],
        [part, 1],
        [0, part],
        [1, part],
        [part, part],
      ]) {
        const x = box.left + 2 + (box.width - 4) * across;
        const y = box.top + 2 + (box.height - 4) * down;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !dots.contains(hit)) problems.push(`loses the point ${across}, ${down}`);
      }
    }
    return [...new Set(problems)];
  });

test('«⋯» covers nothing at any text size', async ({ page, db, shopper, shop }) => {
  test.setTimeout(150_000);
  // Every star is pressed: so it is a tenth larger.
  const products = await db.product.findMany({ where: { isGlobal: true } });
  await db.favorite.createMany({
    data: products.map(({ id }) => ({ userId: shopper.id, productId: id })),
  });
  await page.goto(shopper.address);
  await expect(card(page, shop.long)).toBeVisible();
  await page.waitForLoadState('networkidle');
  const names = ['Авокадо', 'Апельсин', 'Брокколи', 'Виноград', 'Клубника', 'Круассан', LONG.name];
  for (const width of isPhone() ? [320, 375] : [320, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const scale of [100, 110, 125, 150, 175, 200]) {
      await page.evaluate((size) => {
        (document.activeElement as HTMLElement | null)?.blur();
        document.documentElement.style.fontSize = size;
      }, `${scale}%`);
      await page.waitForTimeout(300);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      for (const name of names) {
        const target = dots(page, name);
        const where = `${name}, ${width} px, ${scale} %`;
        await target.evaluate((one) => one.scrollIntoView({ block: 'center' }));
        if (isPhone()) {
          // At rest a finger never meets it.
          await expect.soft(target, where).toHaveCSS('opacity', '0');
          await expect.soft(target, where).toHaveCSS('pointer-events', 'none');
        } else {
          expect.soft(await dotsProblems(target), `at rest: ${where}`).toEqual([]);
          await target.hover();
          await page.waitForTimeout(200);
          expect.soft(await dotsProblems(target), `under the mouse: ${where}`).toEqual([]);
        }
        await target.focus();
        await target.evaluate((one) => one.scrollIntoView({ block: 'center' }));
        await expect.soft(target, where).toHaveCSS('opacity', '1');
        expect.soft(await dotsProblems(target), `with the focus: ${where}`).toEqual([]);
        expect
          .soft(await page.evaluate(() => document.documentElement.scrollWidth), where)
          .toBe(wide);
        if (name === 'Виноград') await shoot(page, `ru-${width}-text${scale}-dots`);
        await target.blur();
      }
    }
  }
  // The largest text: the keyboard brings the button into sight.
  await card(page, shop.long).evaluate((one) => one.scrollIntoView({ block: 'end' }));
  await card(page, shop.long).focus();
  for (let step = 0; step < 4; step += 1) {
    await page.keyboard.press(tabKey());
    if (await dots(page, LONG.name).evaluate((one) => one === document.activeElement)) break;
  }
  await expect(dots(page, LONG.name)).toBeFocused();
  await expect(dots(page, LONG.name)).toBeInViewport({ ratio: 1 });
  if (!isPhone()) return;
  await longPress(page, card(page, shop.long));
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The room above a card goes with the focus, and a tap still takes the card it is on.
  const later = page.getByTestId('product-card').last();
  await later.evaluate((one) => one.scrollIntoView({ block: 'center' }));
  await dots(page, 'Авокадо').evaluate((one) => {
    (one as HTMLElement).focus({ preventScroll: true });
  });
  await later.tap();
  await expect(later).toHaveClass(/ring-green-500/);
  await expect(
    page.getByText(ru.catalog.selectionBar.selected.replace('{count}', '1'))
  ).toBeVisible();
});

// Include soft hyphens in the range: the browser paints a hyphen as an extra
// rect at the end of the line, unlike a forced break from overflow-wrap.
const labelProblems = (labels: Locator) =>
  labels.evaluateAll((elements) => {
    const problems: string[] = [];
    const range = document.createRange();
    for (const element of elements) {
      if (element.matches('h1, h2, .modal-footer button')) {
        const body =
          element.closest('[role="dialog"]')?.querySelector('.modal-body') ?? document.body;
        const size = getComputedStyle(element).fontSize;
        const base = getComputedStyle(body).fontSize;
        if (parseFloat(size) < parseFloat(base))
          problems.push(`${element.textContent}: ${size} < ${base}`);
      }
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        for (const { 0: word, index } of node.data.matchAll(/[\p{L}\u00ad]+/gu)) {
          range.setStart(node, index);
          range.setEnd(node, index + word.length);
          const rects = [...range.getClientRects()];
          for (let i = 1; i < rects.length; i++) {
            const end = rects[i - 1];
            if (Math.abs(rects[i].top - end.top) < 1) continue;
            const hyphen = i > 1 && Math.abs(rects[i - 2].top - end.top) < 1 && end.width > 0;
            if (!hyphen) problems.push(`${word} split without a hyphen`);
          }
        }
      }
    }
    return problems;
  });

// A star (or the remove button in favourites) straddles its own corner, never another
// tile. Measuring just the grid tracks misses pictures and labels spilling out of a button.
const gridLayout = (cards: Locator) =>
  cards.evaluateAll((elements) => {
    const overlaps = (a: DOMRect, b: DOMRect) =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const tiles = elements.map((card) => ({
      box: card.getBoundingClientRect(),
      corner: card.parentElement!.querySelector('button[title]')!.getBoundingClientRect(),
      picture: card.querySelector('img, svg')!.getBoundingClientRect(),
      names: Array.from(card.querySelectorAll('span[lang]'), (name) =>
        name.getBoundingClientRect()
      ),
    }));
    const problems: string[] = [];
    for (const [i, { box, corner, picture, names }] of tiles.entries()) {
      if (overlaps(corner, picture)) problems.push(`corner over picture ${i}`);
      for (const part of [picture, ...names]) {
        if (
          part.left < box.left ||
          part.right > box.right ||
          part.top < box.top ||
          part.bottom > box.bottom
        )
          problems.push(`content outside card ${i}`);
      }
      for (const [j, other] of tiles.entries()) {
        if (i === j) continue;
        if (
          overlaps(box, other.box) ||
          overlaps(corner, other.box) ||
          overlaps(corner, other.corner)
        )
          problems.push(`tiles ${i} and ${j} overlap`);
      }
    }
    return { columns: new Set(tiles.map(({ box }) => box.left)).size, problems };
  });

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`large text: catalogue, favourites and personal import (${locale})`, async ({
    page,
    context,
    db,
    shop,
    shopper,
  }) => {
    test.skip(!isPhone(), 'Phone widths');
    const t = messagesOf(locale);
    await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: ON }]);
    const products = await db.product.findMany({
      where: { categoryId: shop.categoryId, isGlobal: true },
      orderBy: { name: 'asc' },
      take: 6,
    });
    await db.favorite.createMany({
      data: products.map(({ id }) => ({ userId: shopper.id, productId: id })),
    });

    for (const [width, scale] of [
      [375, 100],
      [320, 200],
    ]) {
      const state = `${locale}-${width}-text${scale}`;
      await page.setViewportSize({ width, height: 740 });
      const visit = async (url: string) => {
        await page.goto(url);
        await page.evaluate(
          (size) => (document.documentElement.style.fontSize = size),
          `${scale}%`
        );
        await expect(button(page.locator('header'), t.nav.logout)).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
      };
      const checkGrid = async (name: string, cards: Locator) => {
        await expect(cards.nth(5)).toBeVisible();
        const label = `${state}-${name}`;
        expect
          .soft(await page.evaluate(() => document.documentElement.scrollWidth), label)
          .toBe(width);
        const { columns, problems } = await gridLayout(cards);
        if (scale === 100) expect.soft(columns, label).toBe(3);
        else {
          expect.soft(columns, label).toBeLessThan(3);
          expect.soft(problems, label).toEqual([]);
        }
        await cards.first().evaluate((card) => card.scrollIntoView({ block: 'center' }));
        await shoot(page, label);
      };
      const checkDialog = async (panel: Locator, name: string) => {
        await expect(panel.locator('h2')).toBeVisible();
        await expect(panel.locator('.modal-footer button').first()).toBeVisible();
        const labels = panel.locator('h2, button:visible');
        expect.soft(await labelProblems(labels), `${state}-${name}`).toEqual([]);
      };
      const heading = async (title: string, name: string) => {
        const h2 = dialog(page, title).getByRole('heading', { name: title });
        await expect(h2).toBeVisible();
        await checkDialog(dialog(page, title), name);
        await h2.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
        await shoot(page, `${state}-${name}`);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      };

      await visit(shopper.address);
      await expect(page.getByTitle(t.catalog.shared.removeFavorite).first()).toBeVisible();
      await checkGrid('products', page.getByTestId('product-card'));
      await expect
        .soft(button(page.locator('header'), t.nav.logout), state)
        .toBeInViewport({ ratio: 1 });
      const addProduct = page.getByRole('button', { name: t.catalog.products.addOwn });
      expect.soft(await labelProblems(addProduct), `${state}-add-own`).toEqual([]);
      await press(addProduct);
      await heading(t.catalog.addProduct.title, 'add-product');
      await tile(page, shop.grapes).locator('.card-actions').press('Enter');
      await press(button(page.getByRole('dialog'), t.catalog.ownVariants.addVariant));
      await heading(t.catalog.ownVariants.addVariant, 'add-variant');

      await visit('/categories/favorites');
      const remove = page.getByTitle(t.catalog.shared.removeFavorite);
      await expect(remove).toHaveCount(products.length);
      const favoritesTitle = page.getByRole('heading', { name: t.catalog.favoritesPage.title });
      await expect(favoritesTitle).toBeVisible();
      expect.soft(await labelProblems(favoritesTitle), `${state}-favorites`).toEqual([]);
      if (scale === 200) await shoot(page, `${state}-favorites-title`);
      await checkGrid('favorites', remove.locator('..').locator('button:first-child'));

      await visit(`/lists/${shopper.listId}`);
      await press(button(page, t.lists.emptyState.importFromText));
      const labels = t.lists.importModal;
      const panel = dialog(page, labels.title);
      const footer = panel.locator('.modal-footer');
      await expect(footer).toBeVisible();
      await shoot(page, `${state}-import`);
      // Measure before any click can scroll a missing action back into view.
      const checkButtons = async (action: string) => {
        await checkDialog(panel, action);
        const bounds = await boxOf(panel);
        for (const text of [labels.cancel, action]) {
          const box = await boxOf(button(footer, text));
          expect.soft(box.left, text).toBeGreaterThanOrEqual(Math.max(0, bounds.left));
          expect.soft(box.right, text).toBeLessThanOrEqual(Math.min(width, bounds.right));
          expect.soft(box.top, text).toBeGreaterThanOrEqual(Math.max(0, bounds.top));
          expect.soft(box.bottom, text).toBeLessThanOrEqual(Math.min(740, bounds.bottom));
        }
      };
      await checkButtons(labels.review);
      await panel.getByRole('textbox').fill('Milk');
      await press(button(footer, labels.review));
      await expect(button(footer, labels.import)).toBeVisible();
      await checkButtons(labels.import);
    }
  });

  test(`every window fits at 320 and 375 px and with large text (${locale})`, async ({
    page,
    db,
    context,
    shopper,
    shop,
  }) => {
    test.skip(!isPhone(), 'Phone widths');
    test.setTimeout(300_000);
    const t = messagesOf(locale);
    const texts = t.catalog.ownVariants;
    await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: ON }]);
    await makeVariant(db, shopper.id, shop.long, TYPED[locale]);
    // Four cards in all: a second row under the names of the first one.
    await makeVariant(
      db,
      shopper.id,
      shop.long,
      { ru: 'Мятные', en: 'Minty', es: 'Menta' }[locale]
    );
    const parent = { ru: LONG.name, en: LONG.nameEn, es: LONG.nameEs }[locale];
    const menu = dialog(page, parent);
    const variants = dialog(page, t.catalog.shared.variantsTitle.replace('{name}', parent));
    const sizes = async (name: string) => {
      for (const [width, scale] of [
        [375, 100],
        [320, 100],
        [375, 200],
        [320, 200],
      ]) {
        await page.setViewportSize({ width, height: 740 });
        await page.evaluate((size) => {
          document.documentElement.style.fontSize = size;
        }, `${scale}%`);
        await page.waitForTimeout(150);
        const state = `${name}, ${locale}, ${width} px, ${scale} %`;
        expect.soft(await windowProblems(page), state).toEqual([]);
        expect.soft(await pressProblems(page, state), state).toEqual([]);
        await shoot(page, `${locale}-${width}-text${scale}-${name}`);
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ''));
    };
    /** The picture keeps its size, so the name of the product has room for its words. */
    const readableParent = async () => {
      const body = form(page, t).locator('.modal-body');
      await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
      for (const width of [375, 320]) {
        await page.setViewportSize({ width, height: 740 });
        const name = body.locator('span[lang]').first();
        await expect(name).toHaveText(parent);
        expect.soft(await scraps(name), `the name, ${width} px, 200 %`).toEqual([]);
        const picture = await boxOf(body.locator('img, svg').first());
        expect.soft(picture.right - picture.left, `the picture, ${width} px, 200 %`).toBe(48);
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ''));
    };
    const closeWindow = async () => {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    };

    await page.goto(shopper.address);
    await expect(card(page, shop.long)).toBeVisible();
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 740 });
      // The button shows itself with the focus of a keyboard.
      await dots(page, parent, t).focus();
      expect.soft(await dotsProblems(dots(page, parent, t)), `${width} px`).toEqual([]);
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await shoot(page, `${locale}-${width}-text100-0-cards`);
    }

    await page.keyboard.press('Enter');
    await expect(menu).toBeVisible();
    await sizes('1-menu');
    await button(menu, texts.addVariant).tap();
    await nameField(page, t).fill(TYPED[locale]);
    await expect(form(page, t).getByText(texts.taken)).toBeVisible();
    await sizes('2-taken');
    await readableParent();
    await nameField(page, t).fill(TYPED[locale].split(' ')[1]);
    const submit = form(page, t).locator('button[type="submit"]');
    await expect(submit).toHaveText(texts.notThis);
    await sizes('3-similar');
    await submit.tap();
    await expect(button(form(page, t), texts.addToList)).toBeVisible();
    await sizes('4-created');
    await button(form(page, t), texts.addToList).tap();
    await expect(form(page, t).getByRole('link')).toBeVisible();
    await sizes('4-added');
    await closeWindow();
    await chip(page, shop.long).tap();
    await expect(variants).toBeVisible();
    await sizes('5-variants');
    const mine = variants
      .locator('div:has(> [data-testid="variant-card"])')
      .filter({ hasText: TYPED[locale] });
    await mine.getByTitle(t.catalog.shared.addFavorite).tap();
    await expect(mine.getByTitle(t.catalog.shared.removeFavorite)).toBeVisible();
    await sizes('5-variants-starred');
    await button(variants, texts.deleteNamed.replace('{name}', TYPED[locale])).tap();
    await expect(dialog(page, texts.deleteTitle)).toBeVisible();
    await sizes('6-delete');
    await page.route('**/variants/*', (route) => route.abort());
    await button(dialog(page, texts.deleteTitle), t.common.delete).tap();
    await expect(dialog(page, texts.deleteTitle).getByRole('alert')).toHaveText(texts.noAnswer);
    await sizes('6-delete-refused');
    await closeWindow();
    await chip(page, shop.long).tap();
    await button(variants, texts.renameNamed.replace('{name}', TYPED[locale])).tap();
    await sizes('7-rename');
    const renamed = dialog(page, texts.renameTitle);
    await nameField(page, t).fill('Xyz');
    await expect(renamed.locator('button[type="submit"]')).toBeEnabled();
    await renamed.locator('button[type="submit"]').tap();
    await expect(renamed.getByRole('alert')).toHaveText(texts.noAnswer);
    await sizes('7-rename-refused');
    await page.unroute('**/variants/*');
    await renamed.locator('button[type="submit"]').tap();
    await expect(renamed.getByText(texts.renamed.replace('{name}', 'Xyz'))).toBeVisible();
    await sizes('7-renamed');
    await closeWindow();
    await page.getByRole('button', { name: t.catalog.products.addOwn }).tap();
    await sizes('8-add-product');
    await button(page.getByRole('dialog'), texts.kindVariant).tap();
    await page.getByLabel(texts.parentLabel).fill(parent.slice(0, 8));
    await expect(page.getByRole('status')).toHaveText(texts.parentChoose);
    await sizes('9-parent');
    await page.getByLabel(texts.parentLabel).fill('Qwqwqw');
    await expect(page.getByRole('status')).toHaveText(texts.parentNone);
    await sizes('9-parent-none');
    await page.route('**/api/search?**', (route) => route.fulfill({ status: 500, body: '{}' }));
    await page.getByLabel(texts.parentLabel).fill('Abcabc');
    await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(
      t.catalog.shared.searchFailed
    );
    await sizes('9-parent-failed');
    await closeWindow();
    await dots(page, parent, t).focus();
    await page.keyboard.press('Enter');
    await button(menu, texts.addVariant).tap();
    await nameField(page, t).fill('Abcabcabc');
    await expect(form(page, t).getByRole('alert')).toHaveText(t.catalog.shared.searchFailed);
    await sizes('10-search-failed');
  });
}
