import { expect, test, type Page } from '@playwright/test';
import {
  LOCALIZED_API_ERROR_HEADER,
  LOCALIZED_API_ERROR_VALUE,
} from '../../src/lib/api-error-source';
import {
  createShoppingItem,
  E2E_LIST_ID,
  e2eCategory,
  e2eMilkProduct,
  mockAuthenticatedShopping,
} from './fixtures/auth';
import {
  expectButtonsReachable,
  expectKeyboardFooter,
  expectScrollUnchanged,
  mockModalAdmin,
  modalPanel,
  openModal,
  screenshotModal,
  scrollBodyToEnd,
  tapWithoutScroll,
} from './fixtures/modal-footer';

async function openAdminProducts(page: Page) {
  // Suspense may replace the initially visible HTML during hydration. The pending-emoji
  // query is issued by the mounted client screen, after its real handlers are attached.
  await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/admin/products/pending-emoji'
    ),
    page.goto('/admin/products'),
  ]);
}

// Local only, all API traffic is handled by mockAuthenticatedShopping + overrides.
// Admin scenarios sign a session for a real admin row in an isolated loopback fixture
// PostgreSQL (never a working database). The URL is validated by playwright.config.ts:
//   MODAL_FOOTER_TEST_DATABASE_URL='postgresql://modal_footer_fixture:modal_footer_fixture@127.0.0.1:55432/clickmoji_modal_footer_test' \
//   npx playwright test tests/e2e/modal-footer.spec.ts --project=modal-webkit --workers=1
// Without that variable the non-admin scenarios still run and the admin ones fail loudly.
// No provider request, setContent(), or component-only fake route is used.
const productRoute = `/categories/${e2eCategory.id}/products?listId=${E2E_LIST_ID}`;
const importTitle = 'Импорт списка';
const addTitle = 'Добавить товар';
const createTitle = 'Создать новый список';
const bulkTitle = '📦 Множественное добавление продуктов';
const moveTitle = /Управление товарами:/;
const unavailable =
  'Сервис временно недоступен. Попробуйте ещё раз позднее. Запрос не был сохранён.';

// Enter /lists by the real navigation after SessionProvider has loaded. Direct
// cold navigation hits an unrelated pre-existing loading-session redirect race.
// Phone widths hide the user name in the header (md:inline) and show the visible
// "Аккаунт" link instead. The bottom nav renders that account item only for a signed-in
// session, so it is the readiness signal, and it stays unambiguous next to the header link.
async function goToLists(page: Page) {
  await page.goto('/categories');
  const bottomNav = page.getByRole('navigation');
  await expect(bottomNav.getByRole('link', { name: 'Аккаунт', exact: true })).toBeVisible();
  await bottomNav.getByRole('link', { name: 'Списки', exact: true }).tap();
  await expect(page).toHaveURL('/lists');
}

// The service worker claims the page while a test runs. In WebKit the requests of a claimed page
// skip page.route and reach the real server.
test.use({ serviceWorkers: 'block' });

const browserErrors = new WeakMap<Page, string[]>();

for (const height of [667, 812]) {
  test.describe(`AGE-1541 modal footer 375x${height}`, () => {
    test.use({ viewport: { width: 375, height }, hasTouch: true, isMobile: true });

    test.beforeEach(async ({ baseURL, page }) => {
      // In particular, never send the test-only admin JWT to a deployed application.
      const target = new URL(baseURL!);
      expect(target.protocol).toBe('http:');
      expect(target.hostname).toBe('localhost');
      const errors: string[] = [];
      browserErrors.set(page, errors);
      page.on('pageerror', (error) => errors.push(error.message));
    });

    test.afterEach(async ({ page }) => {
      expect(browserErrors.get(page), 'No mock-shape crashes or unhandled browser errors').toEqual(
        []
      );
    });

    test('ImportListModal error keeps BOTH footer actions above navigation @smoke', async ({
      page,
    }, testInfo) => {
      await mockAuthenticatedShopping(
        page,
        Array.from({ length: 20 }, (_, index) => createShoppingItem(`background-${index}`))
      );
      const requests: unknown[] = [];
      await page.route('**/api/lists/import-text', async (route) => {
        requests.push(route.request().postDataJSON());
        await route.fulfill({
          status: 503,
          headers: { [LOCALIZED_API_ERROR_HEADER]: LOCALIZED_API_ERROR_VALUE },
          json: { error: unavailable },
        });
      });
      await page.goto(`/lists/${E2E_LIST_ID}`);
      const opener = page.getByRole('button', { name: /Импорт из текста/ });
      await expect(opener).toBeVisible();
      // A real scrolled background catches autofocus/body-unlock jumps to the top.
      await page.evaluate(() => window.scrollTo(0, 30));
      const scrollY = await openModal(page, opener, importTitle);
      expect(scrollY).toBe(30);
      const panel = modalPanel(page, importTitle);
      const input = panel.getByRole('textbox');
      await input.fill('Молоко 2 л\nХлеб');
      await expectScrollUnchanged(page, scrollY, 'typing import text');
      await panel.getByRole('button', { name: 'Проверить строки' }).click();
      await expect(panel.getByRole('listitem')).toHaveCount(2);
      await expectScrollUnchanged(page, scrollY, 'import preview');
      // State setup only: requestSubmit invokes the actual React form + mocked API,
      // WITHOUT scrolling the broken footer into view to manufacture the error state.
      await panel.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
      await expect(panel.getByRole('alert')).toHaveText(unavailable);
      await expectScrollUnchanged(page, scrollY, 'import error response');
      await screenshotModal(page, testInfo, 'import-list-error');
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      const submit = panel.getByRole('button', { name: /Импортировать/ });
      await expectButtonsReachable(page, [cancel, submit], scrollY);
      await tapWithoutScroll(page, submit, scrollY);
      await expect.poll(() => requests.length).toBe(2);
      expect(requests).toEqual(
        Array(2).fill({
          text: 'Молоко 2 л\nХлеб',
          listId: E2E_LIST_ID,
          requestId: expect.any(String),
        })
      );
      await expect(panel.getByRole('alert')).toHaveText(unavailable);
      await expectScrollUnchanged(page, scrollY, 'retry error response');
      await expectKeyboardFooter(page, [cancel, submit], scrollY);
      await screenshotModal(page, testInfo, 'import-list-keyboard');
      await tapWithoutScroll(page, cancel, scrollY);
      await expect(page.getByRole('heading', { name: importTitle, exact: true })).toHaveCount(0);
      await expectScrollUnchanged(page, scrollY, 'closing import error');
      await expect(page).toHaveURL(`/lists/${E2E_LIST_ID}`);
    });

    test('ImportListModal partial report keeps parsing again reachable and resends ONLY open lines @smoke', async ({
      page,
    }, testInfo) => {
      await mockAuthenticatedShopping(page);
      const openLines = Array.from(
        { length: 18 },
        (_, index) => `Неразобранный товар ${index + 1}`
      );
      const requests: { text: string; listId: string; requestId: string }[] = [];
      let answerRetry!: () => void;
      const retryAnswered = new Promise<void>((resolve) => (answerRetry = resolve));
      await page.route('**/api/lists/import-text', async (route) => {
        requests.push(route.request().postDataJSON());
        if (requests.length === 2) await retryAnswered;
        await route.fulfill({
          status: 200,
          json: {
            results: {
              added:
                requests.length === 1
                  ? [{ id: 'milk', name: 'Молоко', category: e2eCategory.name }]
                  : [],
              created: [],
              unresolved: openLines.map((text, index) => ({
                line: requests.length === 1 ? index + 1 : index,
                text,
                name: text,
                kind: 'unavailable',
                cards: [],
                rejected: [],
                message: 'Повторите позже',
              })),
            },
          },
        });
      });
      await page.goto(`/lists/${E2E_LIST_ID}`);
      const scrollY = await openModal(
        page,
        page.getByRole('button', { name: /Импорт из текста/ }),
        importTitle
      );
      const panel = modalPanel(page, importTitle);
      await panel.getByRole('textbox').fill('Молоко\n' + openLines.join('\n'));
      await expectScrollUnchanged(page, scrollY, 'typing partial import');
      await panel.getByRole('button', { name: 'Проверить строки' }).click();
      await expect(panel.getByRole('listitem')).toHaveCount(openLines.length + 1);
      await panel.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
      await expect(panel.getByRole('status')).toContainText('Импорт выполнен частично');
      await expectScrollUnchanged(page, scrollY, 'partial report');
      await screenshotModal(page, testInfo, 'import-list-partial-result');
      const again = panel.getByRole('button', { name: 'Разобрать ещё раз' });
      const close = panel.getByRole('button', { name: 'Закрыть', exact: true }).last();
      await expectButtonsReachable(page, [again, close], scrollY);
      await tapWithoutScroll(page, again, scrollY);
      await expect.poll(() => requests.length).toBe(2);
      expect(requests[1].text).toBe(openLines.join('\n'));
      expect(requests[1].requestId).not.toBe(requests[0].requestId);
      // While the request runs, the former report stays and a second status shows the progress. Wait
      // for it: the request leaves before the window renders, when the button is still enabled.
      await expect(panel.getByRole('status')).toHaveText(['Импорт выполнен частично', 'Импорт...']);
      await expect(again).toBeDisabled();
      answerRetry();
      await expect(again).toBeEnabled();
      await expect(panel.getByRole('status')).toContainText('Импорт выполнен частично');
      await expectScrollUnchanged(page, scrollY, 'partial retry response');
      await screenshotModal(page, testInfo, 'import-list-retry');
    });

    test('AddProductModal error keeps BOTH footer actions reachable @smoke', async ({
      page,
    }, testInfo) => {
      await mockAuthenticatedShopping(page);
      const requests: unknown[] = [];
      await page.route('**/api/products/smart-create', async (route) => {
        requests.push(route.request().postDataJSON());
        await route.fulfill({ status: 503, json: { error: unavailable } });
      });
      await page.goto(productRoute);
      const scrollY = await openModal(
        page,
        page.getByRole('button', { name: /Добавить свой товар/ }),
        addTitle
      );
      const panel = modalPanel(page, addTitle);
      await panel.getByRole('textbox').fill('Соевое молоко');
      await expectScrollUnchanged(page, scrollY, 'typing product name');
      const submit = panel.getByRole('button', { name: 'Похожих товаров нет. Создать новый' });
      await expect(submit).toBeEnabled();
      await panel.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
      await expect(panel.getByRole('alert')).toHaveText(unavailable);
      await expectScrollUnchanged(page, scrollY, 'product error response');
      await screenshotModal(page, testInfo, 'add-product-error');
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      await expectButtonsReachable(page, [cancel, submit], scrollY);
      await tapWithoutScroll(page, submit, scrollY);
      await expect.poll(() => requests.length).toBe(2);
      expect(requests).toEqual(
        Array(2).fill({
          productName: 'Соевое молоко',
          categoryId: e2eCategory.id,
          confirmation: { name: 'Соевое молоко', rejected: [] },
        })
      );
      await expect(panel.getByRole('alert')).toHaveText(unavailable);
      await expectScrollUnchanged(page, scrollY, 'product retry response');
      await expectKeyboardFooter(page, [cancel, submit], scrollY);
      await screenshotModal(page, testInfo, 'add-product-keyboard');
      await tapWithoutScroll(page, cancel, scrollY);
      await expect(page.getByRole('heading', { name: addTitle, exact: true })).toHaveCount(0);
      await expectScrollUnchanged(page, scrollY, 'closing add product');
      await expect(page).toHaveURL(productRoute);
    });

    test('CreateListModal footer creates and cancels without page scrolling @smoke', async ({
      page,
    }, testInfo) => {
      await mockAuthenticatedShopping(page);
      const requests: unknown[] = [];
      await page.route('**/api/lists', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        requests.push(route.request().postDataJSON());
        await route.fulfill({
          status: 201,
          json: { id: 'created-list', name: 'Мобильный список', isActive: false },
        });
      });
      await goToLists(page);
      const opener = page.getByRole('button', { name: /Новый список/ });
      const scrollY = await openModal(page, opener, createTitle);
      const panel = modalPanel(page, createTitle);
      await panel.getByRole('textbox').fill('Мобильный список');
      await expectScrollUnchanged(page, scrollY, 'typing list name');
      await screenshotModal(page, testInfo, 'create-list');
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      const submit = panel.getByRole('button', { name: 'Создать', exact: true });
      await expectButtonsReachable(page, [cancel, submit], scrollY);
      await tapWithoutScroll(page, submit, scrollY);
      await expect(page.getByRole('heading', { name: createTitle, exact: true })).toHaveCount(0);
      expect(requests).toEqual([{ name: 'Мобильный список', isActive: false }]);
      await expectScrollUnchanged(page, scrollY, 'create response / close');
      await openModal(page, opener, createTitle);
      await screenshotModal(page, testInfo, 'create-list-cancel');
      await expectKeyboardFooter(page, [cancel, submit], scrollY);
      await tapWithoutScroll(page, cancel, scrollY);
      await expect(page.getByRole('heading', { name: createTitle, exact: true })).toHaveCount(0);
      expect(requests).toHaveLength(1);
      await expectScrollUnchanged(page, scrollY, 'cancel list creation');
    });

    test('VariantMenu overflow keeps close reachable, scrolls only its body and picks a variant @smoke', async ({
      page,
    }, testInfo) => {
      await mockAuthenticatedShopping(page);
      const variants = Array.from({ length: 30 }, (_, index) => ({
        id: `variant-${index}`,
        name: `Вариант ${index + 1}`,
        nameEn: `Variant ${index + 1}`,
        emoji: '🥛',
        imageUrl: null,
      }));
      await page.route('**/api/products?**', (route) =>
        route.fulfill({ status: 200, json: [{ ...e2eMilkProduct, variants }] })
      );
      await page.goto(productRoute);
      const opener = page.getByRole('button', { name: 'Варианты · 30', exact: true });
      const title = 'Молоко: варианты';
      const scrollY = await openModal(page, opener, title);
      const panel = page.getByRole('dialog', { name: title });
      await expect(panel.getByTestId('variant-card')).toHaveCount(30);
      await screenshotModal(page, testInfo, 'variant-menu');
      // Keep the original header dismissal contract and test the shared footer too.
      const close = panel.getByRole('button', { name: 'Закрыть', exact: true });
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      await expectButtonsReachable(page, [close], scrollY);
      await expectKeyboardFooter(page, [cancel], scrollY);
      const last = panel.getByTestId('variant-card').last();
      await scrollBodyToEnd(page, last, scrollY);
      await screenshotModal(page, testInfo, 'variant-menu-scrolled');
      await expectButtonsReachable(
        page,
        [
          close,
          ...(await panel
            .getByTestId('variant-card')
            .all()
            .then((cards) => cards.slice(-3))),
        ],
        scrollY
      );
      await tapWithoutScroll(page, last, scrollY);
      await expect(panel).toHaveCount(0);
      // The picked chip now carries its small English line in the accessible name (AGE-1667 Н1).
      await expect(
        page.getByRole('button', { name: 'Вариант 30 Variant 30', exact: true })
      ).toBeVisible();
      await expectScrollUnchanged(page, scrollY, 'variant selection / close');
    });

    test('BulkImportModal BOTH footer buttons survive long mobile content @smoke', async ({
      page,
    }, testInfo) => {
      await mockModalAdmin(page);
      const requests: unknown[] = [];
      await page.route('**/api/products/bulk-import', async (route) => {
        requests.push(route.request().postDataJSON());
        await route.fulfill({
          status: 200,
          json: { results: { success: [e2eMilkProduct], failed: [] } },
        });
      });
      await openAdminProducts(page);
      await expect(page).toHaveURL('/admin/products');
      const opener = page.getByRole('button', { name: /Массовый импорт/ });
      const scrollY = await openModal(page, opener, bulkTitle);
      const panel = modalPanel(page, bulkTitle);
      await panel.getByRole('textbox').fill('Молоко\nХлеб\nСыр');
      await expectScrollUnchanged(page, scrollY, 'typing bulk import');
      await screenshotModal(page, testInfo, 'bulk-import');
      const submit = panel.getByRole('button', { name: /Импортировать/ });
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      await expectButtonsReachable(page, [submit, cancel], scrollY);
      // Existing success alert is browser-owned too; accept it, do not fake DOM geometry.
      const alert = page.waitForEvent('dialog');
      const action = tapWithoutScroll(page, submit, scrollY);
      const dialog = await alert;
      expect(dialog.type()).toBe('alert');
      expect(dialog.message()).toContain('Импорт завершен');
      await dialog.accept();
      await action;
      await expect(page.getByRole('heading', { name: bulkTitle, exact: true })).toHaveCount(0);
      expect(requests).toEqual([{ productNames: ['Молоко', 'Хлеб', 'Сыр'] }]);
      await expectScrollUnchanged(page, scrollY, 'bulk import response / close');
      await openModal(page, opener, bulkTitle);
      await screenshotModal(page, testInfo, 'bulk-import-cancel');
      await expectKeyboardFooter(page, [cancel], scrollY);
      await tapWithoutScroll(page, cancel, scrollY);
      await expect(page.getByRole('heading', { name: bulkTitle, exact: true })).toHaveCount(0);
      expect(requests).toHaveLength(1);
    });

    test('BulkImportModal inline 503 keeps BOTH footer buttons above navigation @smoke', async ({
      page,
    }, testInfo) => {
      await mockModalAdmin(page);
      const overload = 'Сервис распознавания сейчас перегружен, попробуйте через минуту';
      const requests: unknown[] = [];
      await page.route('**/api/products/bulk-import', async (route) => {
        requests.push(route.request().postDataJSON());
        await route.fulfill({
          status: 503,
          headers: { 'Retry-After': '60' },
          json: { error: overload },
        });
      });
      await openAdminProducts(page);
      const opener = page.getByRole('button', { name: /Массовый импорт/ });
      const scrollY = await openModal(page, opener, bulkTitle);
      const panel = modalPanel(page, bulkTitle);
      await panel.getByRole('textbox').fill('Молоко');
      const submit = panel.getByRole('button', { name: /Импортировать/ });
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      await tapWithoutScroll(page, submit, scrollY);
      await expect(panel.getByRole('alert')).toHaveText(overload);
      await expectScrollUnchanged(page, scrollY, 'bulk import 503 response');
      await screenshotModal(page, testInfo, 'bulk-import-error');
      await expectButtonsReachable(page, [submit, cancel], scrollY);
      await tapWithoutScroll(page, submit, scrollY);
      await expect.poll(() => requests.length).toBe(2);
      await expect(panel.getByRole('alert')).toHaveText(overload);
      await expectScrollUnchanged(page, scrollY, 'bulk import 503 retry response');
      await expectKeyboardFooter(page, [submit, cancel], scrollY);
      await screenshotModal(page, testInfo, 'bulk-import-error-keyboard');
      await tapWithoutScroll(page, cancel, scrollY);
      await expect(page.getByRole('heading', { name: bulkTitle, exact: true })).toHaveCount(0);
      await expectScrollUnchanged(page, scrollY, 'closing bulk import after 503');
      await expect(page).toHaveURL('/admin/products');
    });

    test('ProductMoveModal many products keep BOTH footer actions reachable @smoke', async ({
      page,
    }, testInfo) => {
      await mockModalAdmin(page);
      const target = {
        ...e2eCategory,
        id: 'target-category',
        name: 'Другие продукты',
        nameEn: 'Other products',
        order: 2,
        _count: { products: 0 },
      };
      const products = Array.from({ length: 36 }, (_, index) => ({
        ...e2eMilkProduct,
        id: `move-${index}`,
        name: `Продукт ${index + 1}`,
        categoryId: e2eCategory.id,
      }));
      await page.route('**/api/categories', (route) =>
        route.fulfill({
          status: 200,
          json: [
            { ...e2eCategory, nameEn: 'Dairy', order: 1, _count: { products: products.length } },
            target,
          ],
        })
      );
      await page.route('**/api/products?**', (route) =>
        route.fulfill({ status: 200, json: products })
      );
      const requests: unknown[] = [];
      await page.route('**/api/products/move-category', async (route) => {
        requests.push(route.request().postDataJSON());
        await route.fulfill({ status: 200, json: { success: true, movedCount: 1 } });
      });
      await page.goto('/admin/categories');
      await expect(page).toHaveURL('/admin/categories');
      // Scope to the existing mobile DIV card; the desktop TR also has a
      // "Товары" button, but is horizontally clipped on a narrow viewport.
      const card = page.locator(`div[id="category-${e2eCategory.id}"]`);
      await expect(card).toBeVisible();
      // Background setup only, before measuring opening/typing/action scroll.
      await card.evaluate((element) =>
        window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 150)
      );
      const opener = card.getByRole('button', { name: 'Товары', exact: true });
      const scrollY = await openModal(page, opener, moveTitle);
      const panel = modalPanel(page, moveTitle);
      await expect(panel.getByRole('button', { name: /Продукт \d+/, exact: false })).toHaveCount(
        36
      );
      await screenshotModal(page, testInfo, 'product-move-open');
      const close = panel.getByRole('button', { name: 'Закрыть', exact: true });
      await expectButtonsReachable(page, [close], scrollY);
      await tapWithoutScroll(
        page,
        panel.getByRole('button', { name: 'Продукт 1 Milk', exact: true }),
        scrollY
      );
      await expectScrollUnchanged(page, scrollY, 'selecting product');
      await panel.getByRole('combobox').selectOption(target.id);
      await expectScrollUnchanged(page, scrollY, 'choosing target category');
      await screenshotModal(page, testInfo, 'product-move-selected');
      const move = panel.getByRole('button', { name: '✓ Переместить (1)', exact: true });
      await expectButtonsReachable(page, [move, close], scrollY);
      await expectKeyboardFooter(page, [move, close], scrollY);
      const alert = page.waitForEvent('dialog');
      const action = tapWithoutScroll(page, move, scrollY);
      const dialog = await alert;
      expect(dialog.type()).toBe('alert');
      expect(dialog.message()).toContain('успешно перемещены');
      await dialog.accept();
      await action;
      await expect(page.getByRole('heading', { name: moveTitle })).toHaveCount(0);
      expect(requests).toEqual([{ productIds: ['move-0'], newCategoryId: target.id }]);
      await expectScrollUnchanged(page, scrollY, 'move response / close');
      await openModal(page, opener, moveTitle);
      await screenshotModal(page, testInfo, 'product-move-close');
      await tapWithoutScroll(page, close, scrollY);
      await expect(page.getByRole('heading', { name: moveTitle })).toHaveCount(0);
      expect(requests).toHaveLength(1);
      await expectScrollUnchanged(page, scrollY, 'dismissing product move');
    });

    test('CreateListModal contains focus, Escape closes and restores opener @smoke', async ({
      page,
    }, testInfo) => {
      await mockAuthenticatedShopping(page);
      await goToLists(page);
      const opener = page.getByRole('button', { name: /Новый список/ });
      // Touch does not consistently focus the opener across browser engines.
      await opener.focus();
      const scrollY = await openModal(page, opener, createTitle);
      const panel = modalPanel(page, createTitle);
      const input = panel.getByRole('textbox');
      await expect(input).toBeFocused();
      await input.fill('Проверка фокуса');
      await expectScrollUnchanged(page, scrollY, 'focus test typing');
      await screenshotModal(page, testInfo, 'create-list-focus');
      const cancel = panel.getByRole('button', { name: 'Отмена', exact: true });
      const submit = panel.getByRole('button', { name: 'Создать', exact: true });
      // Geometry remains the primary baseline; focus is a secondary contract.
      await expectButtonsReachable(page, [cancel, submit], scrollY);
      const focusable = panel.locator(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]'
      );
      const first = focusable.first();
      const last = focusable.last();
      await first.evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
      await page.keyboard.press('Shift+Tab');
      await expect.soft(last).toBeFocused();
      await page.keyboard.press('Tab');
      await expect.soft(first).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: createTitle, exact: true })).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expectScrollUnchanged(page, scrollY, 'focus trap / Escape / restore');
    });

    for (const accept of [false, true]) {
      test(`native delete confirmation ${accept ? 'accepts' : 'cancels'} without DB @smoke`, async ({
        page,
      }) => {
        await mockAuthenticatedShopping(page);
        let deleted = false;
        const deletes: string[] = [];
        // Deleting the final list triggers the real client's initialization flow.
        // The base catch-all returns an object, so provide the endpoint's array DTO
        // explicitly; otherwise the disappearing list could falsely pass on a crash.
        await page.route('**/api/lists/init', (route) =>
          route.fulfill({
            status: 200,
            json: [
              {
                id: 'replacement-list',
                name: 'Новый список после удаления',
                isActive: true,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
                _count: { items: 0 },
              },
            ],
          })
        );
        await page.route('**/api/lists', async (route) =>
          route.fulfill({
            status: 200,
            json: deleted
              ? []
              : [
                  {
                    id: E2E_LIST_ID,
                    name: 'E2E список',
                    isActive: true,
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z',
                    _count: { items: 0 },
                  },
                ],
          })
        );
        await page.route(`**/api/lists/${E2E_LIST_ID}`, async (route) => {
          expect(route.request().method()).toBe('DELETE');
          deletes.push(route.request().url());
          deleted = true;
          await route.fulfill({ status: 200, json: { success: true } });
        });
        await goToLists(page);
        const trigger = page.getByRole('button', { name: 'Удалить список', exact: true });
        await expect(trigger).toHaveCount(1);
        const scrollY = await page.evaluate(() => window.scrollY);
        const confirmation = page.waitForEvent('dialog');
        const action = tapWithoutScroll(page, trigger, scrollY);
        const dialog = await confirmation;
        // confirm() is browser-owned. Its OK/Cancel are not DOM buttons and
        // cannot be validated using rect/elementFromPoint or attached as DOM screenshots.
        expect(dialog.type()).toBe('confirm');
        expect(dialog.message()).toBe('Удалить список "E2E список"?');
        if (accept) await dialog.accept();
        else await dialog.dismiss();
        await action;
        await expect(page.getByRole('link', { name: /E2E список/ })).toHaveCount(accept ? 0 : 1);
        await expect(page.getByRole('heading', { name: 'Мои списки', exact: true })).toBeVisible();
        if (accept) {
          await expect(
            page.getByRole('link', { name: /Новый список после удаления/ })
          ).toBeVisible();
        }
        expect(deletes).toHaveLength(accept ? 1 : 0);
        await expectScrollUnchanged(page, scrollY, 'native confirmation result');
        await expect(page).toHaveURL('/lists');
      });
    }
  });
}

// Browser-owned native confirm call sites are intentionally outside the DOM-modal
// geometry contract: list delete (useListsManagement), clear-all (useShoppingListItems),
// admin category/product/user delete (useCategories, useProducts, useUsers).
// At this baseline there are five delete/clear-all confirm() source calls (plus
// unsaved-changes discard confirmation in ProductForm); alerts (including bulk-import
// and move results) are also browser-owned, not a seventh DOM modal. The representative
// delete test verifies native cancel + accept. The history delete dialog has its own
// mobile and focus checks in history.spec.ts.
