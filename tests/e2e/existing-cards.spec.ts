import { expect, test, type Page } from '@playwright/test';
import { E2E_LIST_ID, e2eCategory, mockAuthenticatedShopping } from './fixtures/auth';

// AGE-1979, AC-10: on a narrow phone an existing card is offered while the person types, without any
// request that could create a product, and nothing scrolls sideways. In the import window the card
// belongs to a row of the preview and is written only with the confirmation (AGE-2096).

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

const longName = productCard('cheese', 'Сыр полутвёрдый выдержанный с грецким орехом');
const milk = productCard('milk', 'Молоко', {
  id: 'oat',
  name: 'Овсяное без сахара',
  nameEn: 'Unsweetened oat',
  imageUrl: null,
});

function productCard(id: string, name: string, matchedVariant: object | null = null) {
  return {
    id,
    name,
    nameEn: name,
    isCustom: false,
    imageUrl: null,
    variants: [],
    category: e2eCategory,
    match: 'words',
    matchedVariant,
  };
}

async function open(page: Page) {
  const state = await mockAuthenticatedShopping(page);
  const creations: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/smart-create|import-text|pending-emoji/.test(path)) creations.push(path);
  });
  await page.route('**/api/search?**', async (route) => {
    const term = new URL(route.request().url()).searchParams.get('q')?.toLowerCase() ?? '';
    await route.fulfill({ json: term.startsWith('овсян') ? [milk, longName] : [] });
  });
  return { state, creations };
}

async function expectNoHorizontalScroll(page: Page) {
  const wide = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('.modal-overlay, .modal-overlay *')]
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .filter((node) => ['auto', 'scroll'].includes(getComputedStyle(node).overflowX))
      .map((node) => node.className)
  );
  expect(wide).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
}

async function expectTouchTarget(box: { height: number; width: number } | null) {
  expect(box?.height).toBeGreaterThanOrEqual(44);
  expect(box?.width).toBeGreaterThanOrEqual(44);
}

test('the product form adds an existing card while typing @smoke', async ({ page }, testInfo) => {
  const { state, creations } = await open(page);
  await page.goto(`/categories/${e2eCategory.id}/products`);
  await page.getByRole('button', { name: /Добавить свой товар/ }).click();
  await page.getByLabel('Название товара').fill('овсяное');
  const card = page.getByRole('button', { name: /Молоко \(Овсяное без сахара\)/ });
  await expect(card).toBeVisible();
  await expect(page.getByRole('button', { name: 'Нет, это другой товар' })).toBeVisible();
  await expectTouchTarget(await card.boundingBox());
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('form-cards-375.png') });

  await card.click();
  await expect(
    page.getByText('Товар "Молоко (Овсяное без сахара)" добавлен в список')
  ).toBeVisible();
  expect(state.addItemRequests).toEqual([{ items: [{ productId: 'milk', variantId: 'oat' }] }]);
  expect(creations).toEqual([]);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('form-added-375.png') });
});

test('a row of the import preview takes an existing card @smoke', async ({ page }, testInfo) => {
  const { state, creations } = await open(page);
  const imports: unknown[] = [];
  await page.route('**/api/lists/import-text', async (route) => {
    imports.push(route.request().postDataJSON());
    const results = {
      added: [{ id: 'milk', name: 'Молоко (Овсяное без сахара)', category: 'Молочное' }],
      created: [],
      unresolved: [],
    };
    await route.fulfill({ json: { results } });
  });
  await page.goto(`/lists/${E2E_LIST_ID}`);
  await page
    .getByRole('button', { name: /Импорт из текста/ })
    .first()
    .click();
  await page.getByLabel('Вставьте список покупок').fill('тархун\nовсяное 2 л');
  await page.getByRole('button', { name: 'Проверить строки' }).click();
  await page.getByRole('button', { name: 'Изменить: Овсяное' }).click();
  const card = page.getByRole('button', { name: /Молоко \(Овсяное без сахара\)/ });
  await expect(card).toBeVisible();
  await expectTouchTarget(await card.boundingBox());
  await expectNoHorizontalScroll(page);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('import-cards-375.png') });

  await card.click();
  await expect(page.getByText('Карточка из каталога')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('import-card-taken-375.png') });
  // The press wrote nothing: the card goes with the other rows after the confirmation.
  expect(state.addItemRequests).toEqual([]);
  expect(creations).toEqual([]);
  await page.getByRole('button', { name: 'Импортировать' }).click();
  await expect(page.getByText('Импорт завершён!')).toBeVisible();
  expect(imports).toEqual([
    {
      listId: E2E_LIST_ID,
      requestId: expect.any(String),
      text: 'тархун\nовсяное 2 л',
      choices: [{ line: 1, pick: { productId: 'milk', variantId: 'oat' } }],
    },
  ]);
  expect(state.addItemRequests).toEqual([]);
});

test('the import report fits a narrow phone @smoke', async ({ page }, testInfo) => {
  await open(page);
  await page.route('**/api/lists/import-text', async (route) => {
    const line = (index: number, text: string, rest: object) => ({
      line: index,
      text,
      name: text,
      cards: [],
      rejected: [],
      ...rest,
    });
    const draft = { nameRu: 'Тархун', nameEn: 'Tarragon', categoryId: e2eCategory.id };
    await route.fulfill({
      json: {
        results: {
          added: [{ id: 'bread', name: 'Хлеб', category: 'Хлеб и выпечка', note: '2 шт' }],
          created: [],
          unresolved: [
            line(1, 'овсяное', { kind: 'similar', cards: [milk, longName] }),
            line(2, 'молоко, тархун', { kind: 'split', parts: ['молоко', 'тархун'] }),
            line(3, 'тархун', { kind: 'new', draft, category: e2eCategory.name }),
            line(4, 'байкал', { kind: 'new', draft: { ...draft, nameRu: 'Байкал' } }),
            line(5, 'колокольчик', {
              kind: 'unknown',
              message: 'Неизвестно, завершился ли разбор',
            }),
          ],
        },
      },
    });
  });
  await page.goto(`/lists/${E2E_LIST_ID}`);
  await page
    .getByRole('button', { name: /Импорт из текста/ })
    .first()
    .click();
  await page.getByLabel('Вставьте список покупок').fill('хлеб 2 шт\nовсяное');
  await page.getByRole('button', { name: 'Проверить строки' }).click();
  await page.getByRole('button', { name: /Импортировать/ }).click();
  await expect(page.getByText('Ждут решения: 5')).toBeVisible();
  for (const name of ['Создать 2 новых', 'Разобрать ещё раз']) {
    await expect(page.getByRole('button', { name })).toBeInViewport();
  }
  for (const button of await page.locator('.modal-body button').all()) {
    expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('import-report-375.png') });
  await page.getByText('колокольчик').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('import-report-end-375.png') });
});
