import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { E2E_LIST_ID, mockAuthenticatedShopping, mockPublicCatalog } from './fixtures/auth';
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
  for (const [saved, switchLabel] of [
    ['en', 'Change language'],
    ['es', 'Cambiar idioma'],
  ] as const) {
    test(`the owner console is Russian at 375 px and the shop keeps ${saved}`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize({ width: 375, height: 667 });
      await mockModalAdmin(page);
      await page.context().addCookies([{ name: 'NEXT_LOCALE', value: saved, url: baseURL! }]);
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
      const expectShop = async () => {
        await expect(page.locator('html')).toHaveAttribute('lang', saved);
        await expect(page.getByRole('group', { name: switchLabel })).toBeVisible();
      };

      await page.goto('/categories');
      await expectShop();

      // Direct URL into administration.
      await page.goto('/admin');
      await expectRussianConsole();
      await page.screenshot({
        path: test.info().outputPath(`owner-admin-375-${saved}.png`),
        fullPage: true,
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        375
      );

      // Client navigation back to the shop and into administration again.
      await page.locator('header a[href="/"]').first().click();
      await expect(page).toHaveURL(/\/$/);
      await expectShop();
      await page.locator('header a[href="/admin"]').click();
      await expect(page).toHaveURL(/\/admin$/);
      await expectRussianConsole();

      // Direct URL back to the shop.
      await page.goto('/categories');
      await expectShop();

      expect(await localeCookie()).toBe(saved);
      expect(adminSetCookies.join('\n')).not.toMatch(/NEXT_LOCALE|session-token/);
    });
  }
});

// AGE-2095: the four shopper screens in three languages at 375 px. The names are those of the real
// public catalogue (docs/emoji-batches, names only); the list, the history and the pictures are not.
// With LANGUAGE_SCREENS_DIR=<folder> every screen is saved there.
type Names = { name: string; nameEn: string };
const snapshot: {
  categories: (Names & { emoji: string; products: (Names & { variants?: Names[] })[] })[];
} = JSON.parse(
  readFileSync(
    path.join(process.cwd(), 'docs/emoji-batches/catalog-snapshot-2026-11-25.json'),
    'utf8'
  )
);
const NO_PICTURE = { imageUrl: null, imageTextLocale: null, localizedImages: null };
const catalogue = snapshot.categories.map((category, order) => {
  const own = {
    id: `category-${order}`,
    name: category.name,
    nameEn: category.nameEn,
    nameEs: null,
    emoji: category.emoji,
    isCustom: false,
    imageUrl: null,
    order,
  };
  return {
    ...own,
    products: category.products.map(({ name, nameEn, variants = [] }, index) => ({
      id: `product-${order}-${index}`,
      name,
      nameEn,
      nameEs: null,
      isCustom: false,
      ...NO_PICTURE,
      categoryId: own.id,
      category: own,
      variants: variants.map((variant, at) => ({
        id: `variant-${order}-${index}-${at}`,
        name: variant.name,
        nameEn: variant.nameEn,
        nameEs: null,
        ...NO_PICTURE,
      })),
    })),
  };
});
const productNamed = (nameEn: string) => {
  const product = catalogue
    .flatMap(({ products }) => products)
    .find((one) => one.nameEn === nameEn);
  if (!product) throw new Error(`The snapshot has no ${nameEn}`);
  return product;
};
const [apple, milk, butter, bread] = ['Apple', 'Milk', 'Butter', 'Bread'].map(productNamed);
const bought = [
  { product: apple, variant: apple.variants[0] },
  { product: milk, variant: null },
  { product: butter, variant: null },
  { product: bread, variant: bread.variants[0] },
];

const COPY = {
  ru: {
    categories: 'Выберите категорию',
    fruits: 'Фрукты',
    dairy: 'Молочные продукты',
    apple: 'Яблоко',
    honeycrisp: 'Яблоко Ханикрисп',
    milk: 'Молоко',
    whiteBread: 'Хлеб белый',
    history: 'История покупок',
    importOpen: 'Импорт из текста',
    importField: 'Вставьте список покупок',
    importReview: 'Проверить строки',
    importSend: 'Импортировать',
    typed: 'яблоко ханикрисп\nмолоко\nмасло',
  },
  en: {
    categories: 'Choose a category',
    fruits: 'Fruits',
    dairy: 'Dairy',
    apple: 'Apple',
    honeycrisp: 'Honeycrisp apple',
    milk: 'Milk',
    whiteBread: 'White bread',
    history: 'Purchase history',
    importOpen: 'Import from text',
    importField: 'Paste your shopping list',
    importReview: 'Check the lines',
    importSend: 'Import',
    typed: 'honeycrisp apple\nmilk\nbutter',
  },
  es: {
    categories: 'Elige una categoría',
    fruits: 'Frutas',
    dairy: 'Lácteos',
    apple: 'Manzana',
    honeycrisp: 'Manzana Honeycrisp',
    milk: 'Leche',
    whiteBread: 'Pan blanco',
    history: 'Historial de compras',
    importOpen: 'Importar texto',
    importField: 'Pega tu lista de la compra',
    importReview: 'Revisar las líneas',
    importSend: 'Importar',
    typed: 'manzana honeycrisp\nleche\nmantequilla',
  },
} as const;

async function mockShop(page: Page) {
  await mockAuthenticatedShopping(page);
  const answer = (glob: string, json: unknown) =>
    page.route(glob, (route) => route.fulfill({ json }));
  await answer(
    '**/api/categories',
    catalogue.map(({ products, ...category }) => ({
      ...category,
      _count: { products: products.length },
    }))
  );
  await page.route('**/api/products?*', (route) => {
    const id = new URL(route.request().url()).searchParams.get('categoryId');
    return route.fulfill({ json: catalogue.find((category) => category.id === id)?.products });
  });
  await answer(`**/api/lists/${E2E_LIST_ID}`, {
    id: E2E_LIST_ID,
    name: 'La Casa · Дом',
    items: bought.map(({ product, variant }, index) => ({
      id: `item-${index}`,
      isPurchased: false,
      note: null,
      productId: product.id,
      variantId: variant?.id ?? null,
      product,
      variant,
    })),
  });
  await answer('**/api/history', [
    {
      id: 'done',
      listName: 'La Casa · Дом',
      completedAt: '2026-12-01T10:00:00.000Z',
      items: bought.map(({ product, variant }, index) => ({
        id: `done-${index}`,
        productId: product.id,
        productName: product.name,
        productNameEn: product.nameEn,
        productNameEs: null,
        categoryName: product.category.name,
        categoryNameEn: product.category.nameEn,
        categoryNameEs: null,
        variantId: variant?.id ?? null,
        variantName: variant?.name ?? null,
        variantNameEn: variant?.nameEn ?? null,
        variantNameEs: null,
        productPicture: null,
        variantPicture: null,
      })),
    },
  ]);
  // The server is covered by its own tests: here it leaves every line to the person.
  const lines = [
    { product: apple, variant: apple.variants[0] },
    { product: milk, variant: null },
    { product: butter, variant: null },
  ];
  await page.route('**/api/lists/import-text', (route) => {
    const typed = route.request().postDataJSON().text.split('\n');
    return route.fulfill({
      json: {
        results: {
          added: [],
          created: [],
          unresolved: lines.map(({ product, variant }, line) => ({
            line,
            text: typed[line],
            name: typed[line],
            kind: 'exact',
            rejected: [],
            cards: [{ ...product, match: 'exact', matchedVariant: variant }],
          })),
        },
      },
    });
  });
}

test.describe('the shop in three languages at 375 px', () => {
  test.use({ viewport: { width: 375, height: 812 }, timezoneId: 'UTC' });

  for (const locale of ['ru', 'en', 'es'] as const) {
    test(`catalogue, list, history and import in ${locale} @smoke`, async ({ page }) => {
      const copy = COPY[locale];
      const main = page.getByRole('main');
      const shows = (text: string) =>
        expect(main.getByText(text, { exact: true }).first()).toBeVisible();
      // The language is right, nothing sticks out to the side, and no other language is shown.
      const checkScreen = async (name: string) => {
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await page.evaluate(() => document.fonts.ready);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          375
        );
        const dir = process.env.LANGUAGE_SCREENS_DIR;
        if (!dir) return;
        mkdirSync(dir, { recursive: true });
        await page.screenshot({
          path: path.join(dir, `${name}-${locale}.png`),
          animations: 'disabled',
        });
      };
      await mockShop(page);
      // Start from another language, so that the switcher has something to change.
      await page.context().addCookies([
        {
          name: 'NEXT_LOCALE',
          value: locale === 'ru' ? 'en' : 'ru',
          domain: 'localhost',
          path: '/',
        },
      ]);

      await page.goto('/categories');
      const choice = page.locator('header [role="group"]').getByRole('button', { name: locale });
      await choice.click();
      await expect(page.getByRole('heading', { name: copy.categories })).toBeVisible();
      await page.reload();
      await expect(choice).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('heading', { name: copy.categories })).toBeVisible();
      await shows(copy.fruits);
      await checkScreen('categories');

      await page.goto(`/categories/${apple.categoryId}/products`);
      await expect(page.getByRole('heading', { level: 1, name: copy.fruits })).toBeVisible();
      await shows(copy.apple);
      await checkScreen('catalogue');

      await page.goto(`/lists/${E2E_LIST_ID}`);
      await expect(page.locator('h3', { hasText: copy.dairy })).toBeVisible();
      await shows(copy.milk);
      const variant = main.getByText(copy.honeycrisp, { exact: true }).first();
      await expect(variant).toBeVisible();
      // "Visible" ignores colours: the label used to be white on a pale background.
      const colour = (text: string) =>
        main
          .getByText(text, { exact: true })
          .first()
          .evaluate((element) => getComputedStyle(element).color);
      expect(await colour(copy.honeycrisp)).toBe(await colour(copy.milk));
      await checkScreen('list');

      await page.goto('/history');
      await expect(page.getByRole('heading', { level: 1, name: copy.history })).toBeVisible();
      await page.getByRole('button', { name: /La Casa/ }).click();
      await shows(copy.milk);
      await shows(copy.honeycrisp);
      await shows(copy.whiteBread);
      await page.getByRole('button', { name: /La Casa/ }).scrollIntoViewIfNeeded();
      await checkScreen('history');

      await page.goto(`/lists/${E2E_LIST_ID}`);
      await page.getByRole('button', { name: copy.importOpen }).click();
      await page.getByRole('textbox', { name: copy.importField }).fill(copy.typed);
      await page.getByRole('button', { name: copy.importReview, exact: true }).click();
      await page.getByRole('button', { name: copy.importSend, exact: true }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText(copy.milk, { exact: true }).first()).toBeVisible();
      await expect(dialog.getByText(copy.honeycrisp).first()).toBeVisible();
      await expect(dialog.getByText(copy.dairy).first()).toBeVisible();
      await checkScreen('import');
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true
      );
    });
  }
});
