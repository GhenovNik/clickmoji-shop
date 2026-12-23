import { expect, test } from '@playwright/test';
import { createShoppingItem, E2E_LIST_ID, mockAuthenticatedShopping } from './fixtures/auth';

for (const locale of ['ru', 'en'] as const) {
  test(`text import overload stays inline and can be retried (${locale}) @smoke`, async ({
    page,
  }) => {
    const state = await mockAuthenticatedShopping(page, [createShoppingItem('seed-item')]);
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, domain: 'localhost', path: '/' }]);
    const message =
      locale === 'ru'
        ? 'Сервис распознавания сейчас перегружен, попробуйте через минуту'
        : 'The recognition service is overloaded right now. Please try again in a minute.';
    const requests: unknown[] = [];
    const dialogs: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    });
    // Browser contract only: server retry/quota behavior is covered with the real route in Vitest.
    await page.route('**/api/lists/import-text', async (route) => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) {
        await route.fulfill({
          status: 503,
          headers: {
            'Retry-After': '60',
            [LOCALIZED_API_ERROR_HEADER]: LOCALIZED_API_ERROR_VALUE,
          },
          json: { error: message },
        });
      } else {
        state.items.push(createShoppingItem('imported-item'));
        await route.fulfill({
          status: 200,
          json: {
            results: {
              added: [{ id: 'milk', name: 'Milk', category: 'Dairy' }],
              created: [],
              unresolved: [],
            },
          },
        });
      }
    });
    await page.goto(`/lists/${E2E_LIST_ID}`);
    await page
      .getByRole('button', { name: locale === 'ru' ? 'Импорт из текста' : 'Import from text' })
      .click();
    const input = page.getByRole('textbox', {
      name: locale === 'ru' ? 'Вставьте список покупок' : 'Paste your shopping list',
    });
    const text = 'Milk 2L\nGarlic';
    await input.fill(text);
    await page
      .getByRole('button', { name: locale === 'ru' ? 'Проверить строки' : 'Check the lines' })
      .click();
    const submit = page.getByRole('button', {
      name: locale === 'ru' ? 'Импортировать' : 'Import',
      exact: true,
    });
    await submit.click();
    await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Garlic' })).toBeVisible();
    await expect(submit).toBeEnabled();
    expect(dialogs).toEqual([]);
    await submit.click();
    await expect(
      page.getByText(locale === 'ru' ? 'Импорт завершён!' : 'Import complete!', { exact: true })
    ).toBeVisible();
    const request = { listId: E2E_LIST_ID, text, requestId: expect.any(String) };
    expect(requests).toEqual([request, request]);
    expect(state.items).toHaveLength(2);
    expect(dialogs).toEqual([]);
  });
}
import {
  LOCALIZED_API_ERROR_HEADER,
  LOCALIZED_API_ERROR_VALUE,
} from '../../src/lib/api-error-source';
