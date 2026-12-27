import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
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
import { PrismaClient } from '../../src/test/playwright-prisma';
import {
  createPerson,
  disposableDatabaseUrl,
  FAMILY_PASSWORD as PASSWORD,
} from './fixtures/family-db';
import { MY_PRODUCTS_DB_ENV, MY_PRODUCTS_ORIGIN as ORIGIN } from './fixtures/my-products-servers';

// AGE-2090: «Account → My products» on a phone. Started by playwright.my-products.config.ts only.
// MY_PRODUCTS_E2E_SHOTS names a folder for the pictures of every state in three languages.
base.skip(!process.env[MY_PRODUCTS_DB_ENV], 'Needs playwright.my-products.config.ts');

const PARTS = ['account', 'api', 'common', 'nav'] as const;
const messagesOf = (locale: Locale) =>
  Object.fromEntries(
    PARTS.map((part) => [
      part,
      JSON.parse(
        readFileSync(path.join(process.cwd(), `src/i18n/messages/${locale}/${part}.json`), 'utf8')
      ),
    ])
  ) as Pick<Messages, (typeof PARTS)[number]>;

const shots = process.env.MY_PRODUCTS_E2E_SHOTS;

// Invented foods, drawn here as plain objects without a face. No file and no outside address
// stands behind them: the browser is answered by the test.
const DRAWINGS = {
  jar:
    '<path d="M20 8h24v8H20z" fill="#8a8f98"/><path d="M14 20q18-8 36 0v34q-18 10-36 0z" fill="#e59a2f"/>' +
    '<path d="M20 30h24v16H20z" fill="#fdf3dc"/>',
  bottle:
    '<path d="M27 4h10v14l8 10v34H19V28l8-10z" fill="#7a9e3b"/><path d="M19 36h26v14H19z" fill="#f4f1d8"/>',
  loaf: '<path d="M8 40c0-24 48-24 48 0v16H8z" fill="#c9803a"/><path d="M20 28l6 10M30 24l6 12M41 28l5 9" stroke="#8a4f17" stroke-width="3"/>',
  cheese:
    '<path d="M6 36l40-22 12 22v20H6z" fill="#f4bc2c"/><path d="M6 36h52v20H6z" fill="#fbd45c"/>',
};
const PICTURES = '/test-drawings/';
const picture = (name: keyof typeof DRAWINGS) => `${PICTURES}${name}.svg`;

const drawPictures = (context: BrowserContext) =>
  context.route(
    (url) => url.pathname.startsWith(PICTURES),
    (route) => {
      const name = path.basename(new URL(route.request().url()).pathname, '.svg');
      const drawing = DRAWINGS[name as keyof typeof DRAWINGS];
      if (!drawing) return route.fulfill({ status: 404 });
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">${drawing}</svg>`,
      });
    }
  );

const LONG_NAME =
  'Домашнее яблочно-грушевое повидло долгой варки без добавленного сахара в большой банке';
const OWN = [
  { name: 'Комбуча с имбирём', drawing: 'bottle' },
  { name: 'Арахисовая паста', drawing: 'jar' },
  { name: LONG_NAME, drawing: null },
  { name: 'Ржаной квас', drawing: 'loaf' },
] as const;

type Shop = { categoryId: string };
type Person = { id: string; email: string; historyId: string };

const test = base.extend<{ person: Person }, { db: PrismaClient; shop: Shop }>({
  db: [
    async ({}, use) => {
      const db = new PrismaClient({
        adapter: createPrismaPgAdapter(
          disposableDatabaseUrl(MY_PRODUCTS_DB_ENV, process.env[MY_PRODUCTS_DB_ENV])
        ),
      });
      await use(db);
      await db.$disconnect();
    },
    { scope: 'worker' },
  ],
  shop: [
    async ({ db }, use) => {
      const found = await db.category.findFirst({ where: { name: 'Продукты' } });
      const category =
        found ??
        (await db.category.create({
          data: {
            name: 'Продукты',
            nameEn: 'Groceries',
            nameEs: 'Comestibles',
            emoji: '',
            order: 1,
            products: {
              create: [
                { name: 'Виноград', nameEn: 'Grapes', nameEs: 'Uvas', emoji: '', isGlobal: true },
              ],
            },
          },
        }));
      if (!(await db.category.findFirst({ where: { name: 'Напитки' } }))) {
        await db.category.create({
          data: { name: 'Напитки', nameEn: 'Drinks', nameEs: 'Bebidas', emoji: '', order: 2 },
        });
      }
      await use({ categoryId: category.id });
    },
    { scope: 'worker' },
  ],
  context: async ({ browser, contextOptions, baseURL }, use) => {
    const context = await browser.newContext({ ...contextOptions, baseURL, locale: 'ru' });
    await context.addCookies([{ name: LOCALE_COOKIE, value: 'ru', url: ORIGIN }]);
    // Nothing outside this machine.
    await context.route(
      (url) => url.origin !== ORIGIN && url.protocol.startsWith('http'),
      (route) => route.abort()
    );
    await drawPictures(context);
    await use(context);
    await context.close();
  },
  person: async ({ db, shop, context }, use) => {
    const person = await createPerson(db, 'Анна');
    const ids: string[] = [];
    for (const [index, { name, drawing }] of OWN.entries()) {
      const product = await db.product.create({
        data: {
          name,
          nameEn: name,
          emoji: '',
          categoryId: shop.categoryId,
          isGlobal: false,
          createdById: person.id,
          imageUrl: drawing && picture(drawing),
          isCustom: !!drawing,
          // The newest first, in the order of the list above.
          createdAt: new Date(Date.now() - index * 1000),
        },
      });
      ids.push(product.id);
    }
    const history = await db.listHistory.create({
      data: {
        userId: person.id,
        listName: 'Покупки',
        items: {
          create: {
            productId: ids[0],
            productName: OWN[0].name,
            productEmoji: '',
            productImageUrl: picture('bottle'),
            categoryName: 'Продукты',
            addedAt: new Date(),
          },
        },
      },
    });
    await signIn(context, person.email);
    await use({ id: person.id, email: person.email, historyId: history.id });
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

async function setLocale(context: BrowserContext, locale: Locale) {
  await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: ORIGIN }]);
}

const dialog = (page: Page) => page.getByRole('dialog');
const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', { name, exact: true });
const row = (page: Page, name: string) =>
  dialog(page).getByRole('button', { name: new RegExp(`^${name}`) });
const accountRow = (page: Page, t: ReturnType<typeof messagesOf>) =>
  page.getByRole('button', { name: new RegExp(`^${t.account.products.title}`) });
const nameField = (page: Page, t: ReturnType<typeof messagesOf>) =>
  dialog(page).getByRole('textbox', { name: t.account.products.nameLabel });

async function openList(page: Page, t = messagesOf('ru')) {
  await page.goto('/account');
  await accountRow(page, t).click();
  await expect(dialog(page)).toBeVisible();
}
async function openProduct(page: Page, name: string, t = messagesOf('ru')) {
  await openList(page, t);
  await row(page, name).click();
  await expect(nameField(page, t)).toBeVisible();
}

/** No sideways scroll, and every control of the window is as large as a finger. */
async function expectFits(page: Page, state: string) {
  const measured = await page.evaluate(() => {
    const window_ = document.querySelector('[role="dialog"]');
    const scrolled = [document.documentElement, ...(window_?.querySelectorAll('*') ?? [])]
      .filter((element) => {
        const { overflowX } = getComputedStyle(element);
        return (
          (element === document.documentElement || /auto|scroll/.test(overflowX)) &&
          element.scrollWidth > element.clientWidth
        );
      })
      .map((element) => element.tagName);
    const small = [
      ...(window_?.querySelectorAll<HTMLElement>('button, input, select, a[href]') ?? []),
    ]
      .filter((element) => element.offsetParent !== null)
      .map((element) => ({ element, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width < 44 || box.height < 44)
      .map(
        ({ element }) =>
          element.textContent || element.getAttribute('aria-label') || element.tagName
      );
    const outside = window_
      ? [...window_.querySelectorAll('button, input, select')].filter((element) => {
          const box = element.getBoundingClientRect();
          return box.left < 0 || box.right > innerWidth;
        }).length
      : 0;
    return { scrolled, small, outside };
  });
  expect(measured, state).toEqual({ scrolled: [], small: [], outside: 0 });
}

async function shoot(page: Page, locale: Locale, name: string) {
  await expectFits(page, `${locale} ${name}`);
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(shots, `${locale}-${name}.png`),
    animations: 'disabled',
  });
}

const LIST = '**/api/account/products';
const ONE = '**/api/account/products/*';

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`AC-17: every state fits 375 px in ${locale}`, async ({ context, page, person, db }) => {
    const t = messagesOf(locale);
    const texts = t.account.products;
    await setLocale(context, locale);
    const answer = (status: number, body: object, headers: Record<string, string> = {}) =>
      page.route(ONE, (route) => route.fulfill({ status, json: body, headers }), { times: 1 });
    const save = () => button(dialog(page), texts.save).click();

    await page.goto('/account');
    await expect(accountRow(page, t)).toContainText('4');
    await shoot(page, locale, '01-account-row');

    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(LIST, async (route) => {
      await held;
      await route.continue();
    });
    await page.reload();
    await accountRow(page, t).click();
    await expect(dialog(page).getByRole('status', { name: texts.loading })).toBeVisible();
    await shoot(page, locale, '02-loading');
    release();
    await expect(row(page, OWN[0].name)).toBeVisible();
    await shoot(page, locale, '03-list');
    await page.unroute(LIST);

    await dialog(page).getByRole('searchbox').fill('zzz');
    await expect(dialog(page).getByText(texts.noResults)).toBeVisible();
    await shoot(page, locale, '04-no-result');
    await button(dialog(page), texts.clear).click();

    await row(page, LONG_NAME).click();
    await expect(nameField(page, t)).toHaveValue(LONG_NAME);
    await shoot(page, locale, '05-edit-long-name');
    await button(dialog(page), t.common.cancel).click();

    await row(page, OWN[0].name).click();
    await expect(button(dialog(page), texts.save)).toBeDisabled();
    await shoot(page, locale, '06-edit');

    await nameField(page, t).fill('Виноград');
    await save();
    await expect(dialog(page).getByText(texts.taken)).toBeVisible();
    await shoot(page, locale, '07-name-taken');

    await nameField(page, t).fill('Виногра');
    await save();
    await expect(dialog(page).getByText(texts.similar)).toBeVisible();
    await button(dialog(page), texts.keepMine).scrollIntoViewIfNeeded();
    await shoot(page, locale, '08-name-similar');

    await nameField(page, t).fill('Чайный гриб');
    await answer(503, { code: 'PRODUCT_BUSY', error: t.api.ownProducts.busy });
    await save();
    await expect(button(dialog(page), texts.again)).toBeVisible();
    await button(dialog(page), texts.again).scrollIntoViewIfNeeded();
    await shoot(page, locale, '09-busy');

    await answer(429, { error: t.api.rateLimited }, { 'Retry-After': '1500' });
    await nameField(page, t).fill('Чайный гриб 2');
    await save();
    await expect(dialog(page).getByRole('alert')).toContainText('25');
    await shoot(page, locale, '10-limit');

    await page.route(ONE, (route) => route.abort(), { times: 1 });
    await save();
    await expect(dialog(page).getByText(texts.notSaved)).toBeVisible();
    await shoot(page, locale, '11-not-saved');

    await page.route(ONE, (route) => route.abort(), { times: 1 });
    await page.route(LIST, (route) => route.abort());
    await save();
    await expect(dialog(page).getByText(texts.unknownSave)).toBeVisible();
    await shoot(page, locale, '12-unknown-save');
    await page.unroute(LIST);

    await answer(401, { error: 'unauthorized' });
    await save();
    await expect(dialog(page).getByText(texts.signedOut)).toBeVisible();
    await shoot(page, locale, '13-signed-out');

    await db.product.updateMany({
      where: { createdById: person.id, name: OWN[0].name },
      data: { name: 'Квашеный имбирь', nameEn: 'Квашеный имбирь', updatedAt: new Date() },
    });
    await save();
    await expect(dialog(page).getByText(texts.conflict)).toBeVisible();
    await shoot(page, locale, '14-conflict');

    await save();
    await expect(dialog(page).getByText(texts.saved, { exact: true })).toBeVisible();
    await shoot(page, locale, '15-saved');

    await row(page, OWN[1].name).click();
    await button(dialog(page), texts.removePicture).click();
    await shoot(page, locale, '16-remove-picture');
    await button(dialog(page), texts.removePicture).click();
    await expect(dialog(page).getByText(texts.pictureRemoved)).toBeVisible();
    await shoot(page, locale, '17-picture-removed');

    await button(dialog(page), texts.delete).click();
    await shoot(page, locale, '18-delete');
    await page.route(ONE, (route) => route.abort(), { times: 1 });
    await page.route(LIST, (route) => route.abort());
    await button(dialog(page), texts.delete).click();
    await expect(dialog(page).getByText(texts.unknownDelete)).toBeVisible();
    await shoot(page, locale, '19-unknown-delete');
    await page.unroute(LIST);
    await button(dialog(page), texts.checkAgain).click();
    await expect(dialog(page).getByText(texts.notDeleted)).toBeVisible();
    await shoot(page, locale, '20-not-deleted');
    await button(dialog(page), texts.delete).click();
    await expect(dialog(page).getByText(texts.deleted, { exact: true })).toBeVisible();
    await shoot(page, locale, '21-deleted');

    await row(page, OWN[3].name).click();
    await db.product.deleteMany({ where: { createdById: person.id, name: OWN[3].name } });
    await nameField(page, t).fill('Квас');
    await save();
    await expect(dialog(page).getByText(texts.gone)).toBeVisible();
    await shoot(page, locale, '22-gone');

    await db.product.deleteMany({ where: { createdById: person.id } });
    await page.reload();
    await accountRow(page, t).click();
    await expect(dialog(page).getByText(texts.empty)).toBeVisible();
    await shoot(page, locale, '23-empty');

    await page.route(LIST, (route) => route.fulfill({ status: 500, json: {} }));
    await page.reload();
    await accountRow(page, t).click();
    await expect(button(dialog(page), t.common.loadState.retry)).toBeVisible();
    await shoot(page, locale, '24-load-failed');
  });
}

test('AC-18: by the keyboard only', async ({ page, person }) => {
  const t = messagesOf('ru');
  const texts = t.account.products;
  await page.goto('/account');
  const opener = accountRow(page, t);
  await expect(opener).toContainText('4');
  const focused = () => page.locator(':focus');
  const tabTo = async (target: Locator) => {
    for (let step = 0; step < 40; step += 1) {
      await page.keyboard.press('Tab');
      if (await target.evaluate((element) => element === document.activeElement)) return;
    }
    throw new Error('The keyboard does not reach the control');
  };
  await tabTo(opener);
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeVisible();
  await expect(row(page, OWN[0].name)).toBeVisible();
  // The focus stays in the window.
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
      true
    );
  }
  await tabTo(row(page, OWN[0].name));
  await page.keyboard.press('Enter');
  await tabTo(nameField(page, t));
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Чайный гриб');
  await page.keyboard.press('Enter');
  await expect(dialog(page).getByText(texts.saved, { exact: true })).toBeVisible();
  await expect(focused()).toContainText('Чайный гриб');

  await page.keyboard.press('Enter');
  await tabTo(button(dialog(page), texts.delete));
  await page.keyboard.press('Enter');
  await expect(dialog(page).getByText(texts.deleteText)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(nameField(page, t)).toBeVisible();
  await tabTo(button(dialog(page), texts.delete));
  await page.keyboard.press('Enter');
  await tabTo(button(dialog(page), texts.delete));
  await page.keyboard.press('Enter');
  await expect(dialog(page).getByText(texts.deleted, { exact: true })).toBeVisible();
  // The neighbour of the row that is gone.
  await expect(focused()).toContainText(OWN[1].name);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(accountRow(page, t)).toBeFocused();
  void person;
});

test('AC-12: a second page changes it first; nothing is written without a press', async ({
  context,
  page,
  person,
  db,
}) => {
  const texts = messagesOf('ru').account.products;
  const t = messagesOf('ru');
  await openProduct(page, OWN[0].name);
  const second = await context.newPage();
  await openProduct(second, OWN[0].name);
  await nameField(second, t).fill('Из второй вкладки');
  await button(dialog(second), texts.save).click();
  await expect(dialog(second).getByText(texts.saved, { exact: true })).toBeVisible();

  await nameField(page, t).fill('Из первой вкладки');
  await button(dialog(page), texts.save).click();
  await expect(dialog(page).getByText(texts.conflict)).toBeVisible();
  await expect(nameField(page, t)).toHaveValue('Из первой вкладки');
  await expect(dialog(page).getByText('Сейчас: Из второй вкладки')).toBeVisible();
  const stored = () =>
    db.product.findFirst({
      where: { createdById: person.id, name: { contains: 'вкладки' } },
      select: { name: true },
    });
  expect(await stored()).toEqual({ name: 'Из второй вкладки' });
  await button(dialog(page), texts.save).click();
  await expect(dialog(page).getByText(texts.saved, { exact: true })).toBeVisible();
  expect(await stored()).toEqual({ name: 'Из первой вкладки' });
});

test('AC-20: a lost network and an expired sign-in lose nothing typed', async ({
  context,
  page,
  person,
  db,
}) => {
  const t = messagesOf('ru');
  const texts = t.account.products;
  await openProduct(page, OWN[0].name);
  await nameField(page, t).fill('Набрано без сети');
  await context.setOffline(true);
  await button(dialog(page), texts.save).click();
  await expect(dialog(page).getByText(texts.unknownSave)).toBeVisible();
  await expect(nameField(page, t)).toHaveValue('Набрано без сети');
  await context.setOffline(false);

  // The sign-in ends; the language stays.
  await context.clearCookies();
  await setLocale(context, 'ru');
  await button(dialog(page), texts.save).click();
  const signIn_ = button(dialog(page), texts.signIn);
  // Either the screen offers to sign in, or the page has already left for it.
  await expect(signIn_.or(page.locator('#email'))).toBeVisible();
  if (await signIn_.isVisible()) await signIn_.click();
  await page.waitForURL(/\/login\?callbackUrl=%2Faccount/);
  // The page is mounted anew once the end of the session is known; typing before that is lost.
  await page.waitForLoadState('networkidle');
  await page.locator('#email').fill(person.email);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(/\/account$/);
  await expect(nameField(page, t)).toHaveValue('Набрано без сети');
  expect(
    await db.product.count({ where: { createdById: person.id, name: 'Набрано без сети' } })
  ).toBe(0);
  await button(dialog(page), texts.save).click();
  await expect(dialog(page).getByText(texts.saved, { exact: true })).toBeVisible();
});

test('AC-20: nobody else, no new tab and nobody after a sign-out sees the draft', async ({
  context,
  page,
  person,
  db,
}) => {
  const t = messagesOf('ru');
  await openProduct(page, OWN[0].name);
  await nameField(page, t).fill('Личный черновик');
  const draft = (on: Page) =>
    on.evaluate(() => sessionStorage.getItem('clickmoji:own-product-draft'));
  expect(await draft(page)).toContain('Личный черновик');

  // A new tab has a store of its own.
  const fresh = await context.newPage();
  await fresh.goto('/account');
  await expect(accountRow(fresh, t)).toBeVisible();
  await expect(dialog(fresh)).toHaveCount(0);
  expect(await draft(fresh)).toBeNull();

  // A duplicated tab has a copy; after another account signs in, it shows nothing of it.
  const [copy] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => void window.open('/account')),
  ]);
  await expect(nameField(copy, t)).toHaveValue('Личный черновик');
  const other = await createPerson(db, 'Борис');
  await context.clearCookies();
  await setLocale(context, 'ru');
  await signIn(context, other.email);
  for (const tab of [page, copy]) {
    await tab.reload();
    await expect(accountRow(tab, t)).toContainText('0');
    await expect(dialog(tab)).toHaveCount(0);
    await expect.poll(() => draft(tab)).toBeNull();
  }

  // The explicit sign-out erases it.
  await context.clearCookies();
  await setLocale(context, 'ru');
  await signIn(context, person.email);
  await openProduct(page, OWN[0].name);
  await nameField(page, t).fill('Перед выходом');
  await page.evaluate(() => sessionStorage.setItem('seen', '1'));
  await page.keyboard.press('Escape');
  await row(page, OWN[0].name).click();
  await nameField(page, t).fill('Перед выходом');
  await page.goto('/categories');
  expect(await draft(page)).toContain('Перед выходом');
  await page.setViewportSize({ width: 1280, height: 812 });
  await button(page, t.nav.logout).click();
  await page.waitForURL(/\/$/);
  expect(await draft(page)).toBeNull();
});

for (const branch of ['deleted', 'kept'] as const) {
  test(`AC-9: the history keeps the name after the product is ${branch}`, async ({
    page,
    person,
    db,
  }) => {
    const t = messagesOf('ru');
    const texts = t.account.products;
    if (branch === 'kept') {
      const other = await createPerson(db, 'Борис');
      const product = await db.product.findFirstOrThrow({
        where: { createdById: person.id, name: OWN[0].name },
      });
      await db.favorite.create({ data: { userId: other.id, productId: product.id } });
    }
    await openProduct(page, OWN[0].name);
    await button(dialog(page), texts.delete).click();
    await button(dialog(page), texts.delete).click();
    await expect(dialog(page).getByText(texts.deleted, { exact: true })).toBeVisible();
    await page.goto('/history');
    await page.getByText('Покупки').first().click();
    await expect(page.getByText(OWN[0].name)).toBeVisible();
    await expect(page.locator(`img[src*="bottle"]`)).toHaveCount(0);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: path.join(shots, `ru-25-history-${branch}.png`) });
    }
  });
}
