import { mkdirSync, readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { createShoppingItem, E2E_LIST_ID, mockAuthenticatedShopping } from './fixtures/auth';

// AGE-2096, AC-7: from a pasted recipe to the added rows on a narrow phone, by keyboard only. The
// API is faked, as in every browser test; what is written is checked on PostgreSQL by
// import-preview.integration.test.tsx. Set SCREENSHOT_DIR to keep the screenshots for the docs.

// A service worker that takes the page over during the test would carry requests past page.route().
test.use({ serviceWorkers: 'block' });

type Language = 'ru' | 'en' | 'es';
type Copy = typeof import('../../src/i18n/messages/ru/lists.json');

type Recipe = { text: string; rows: string[]; edited: string; sent: string; added: string[] };
// `added` is what the route answers for such rows when the catalogue has pork but no neck.
const recipes: Record<Language, Recipe> = {
  ru: {
    text: [
      'Жаркое из свинины',
      'Порций: 4',
      'Ингредиенты:',
      'Свиная шея 600 г',
      'Картофель 1–1,5 кг',
      'Лук 2 шт',
      'Сметана 3 ст. л.',
      'Соль по вкусу',
      'Приготовление:',
      '1. Нарежьте мясо и обжарьте 10 минут.',
      '2. Запекайте при 180 °C около часа.',
      '180°',
    ].join('\n'),
    rows: ['Свиная шея — 600 г', 'Картофель — 1–1,5 кг', 'Лук — 2 шт', 'Сметана — 3 ст. л.'],
    edited: 'Лук 3 шт',
    sent: 'Свиная шея 600 г\nКартофель 1–1,5 кг\nЛук 3 шт\nСметана 3 ст. л.',
    added: ['Свинина — шея, 600 г', 'Картофель — 1–1,5 кг', 'Лук — 3 шт', 'Сметана — 3 ст. л.'],
  },
  en: {
    text: [
      'Potato and pork bake',
      'Serves 4',
      'Ingredients:',
      'Pork neck 600 g',
      'Potato 1 1/2 kg',
      'Onion 2 pcs',
      'Sour cream ½ cup',
      'Salt to taste',
      'Method:',
      '1. Slice the meat and fry it for 10 minutes.',
      '2. Bake at 180 °C for about an hour.',
      '180°',
    ].join('\n'),
    rows: ['Pork neck — 600 g', 'Potato — 1 1/2 kg', 'Onion — 2 pcs', 'Sour cream — ½ cup'],
    edited: 'Onion 3 pcs',
    sent: 'Pork neck 600 g\nPotato 1 1/2 kg\nOnion 3 pcs\nSour cream ½ cup',
    added: ['Pork — neck, 600 g', 'Potato — 1 1/2 kg', 'Onion — 3 pcs', 'Sour Cream — ½ cup'],
  },
  es: {
    text: [
      'Cerdo al horno con papas',
      'Para 4 personas',
      'Ingredientes:',
      'Cuello de cerdo 600 g',
      'Papas 1–1,5 kg',
      'Cebolla 2 uds',
      'Crema agria 3 cucharadas',
      'Sal al gusto',
      'Preparación:',
      '1. Corta la carne y fríela 10 minutos.',
      '2. Hornea a 180 °C durante una hora.',
      '180°',
    ].join('\n'),
    rows: [
      'Cuello de cerdo — 600 g',
      'Papas — 1–1,5 kg',
      'Cebolla — 2 uds',
      'Crema agria — 3 cucharadas',
    ],
    edited: 'Cebolla 3 uds',
    sent: 'Cuello de cerdo 600 g\nPapas 1–1,5 kg\nCebolla 3 uds\nCrema agria 3 cucharadas',
    added: [
      'Cerdo — Cuello, 600 g',
      'Papas — 1–1,5 kg',
      'Cebolla — 3 uds',
      'Crema agria — 3 cucharadas',
    ],
  },
};

async function snapshot(page: Page, testInfo: TestInfo, name: string) {
  const overflow = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('[role="dialog"], [role="dialog"] *')]
      .filter((node) => node.scrollWidth > node.clientWidth && node.clientWidth > 0)
      .filter((node) => getComputedStyle(node).overflowX !== 'visible')
      .map((node) => node.className)
  );
  expect(overflow).toEqual([]);
  const directory = process.env.SCREENSHOT_DIR;
  if (directory) mkdirSync(directory, { recursive: true });
  await page.screenshot({
    path: directory ? `${directory}/${name}.png` : testInfo.outputPath(`${name}.png`),
    animations: 'disabled',
  });
}

/** Goes to a control as the keyboard does, so an unreachable one fails the test. */
async function tabTo(page: Page, target: Locator, key: 'Tab' | 'Shift+Tab' = 'Tab') {
  await expect(target).toBeVisible();
  for (let step = 0; step < 80; step += 1) {
    if (await target.evaluate((node) => node === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  throw new Error(`The keyboard does not reach ${target}`);
}

for (const language of ['ru', 'en', 'es'] as const) {
  test(`a pasted recipe becomes the rows a person confirmed, by keyboard (${language}) @smoke`, async ({
    page,
  }, testInfo) => {
    const lists: Copy = JSON.parse(
      readFileSync(`src/i18n/messages/${language}/lists.json`, 'utf8')
    );
    const copy = lists.importModal;
    const recipe = recipes[language];
    await page.setViewportSize({ width: 375, height: 667 });
    const state = await mockAuthenticatedShopping(page, []);
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: language, domain: 'localhost', path: '/' }]);
    await page.route('**/api/search?**', (route) => route.fulfill({ json: [] }));
    const imports: Array<{ text: string }> = [];
    await page.route('**/api/lists/import-text', async (route) => {
      imports.push(route.request().postDataJSON());
      state.items.push(createShoppingItem('imported-item'));
      const added = recipe.added.map((row, index) => {
        const [name, note] = row.split(' — ');
        return { id: `added-${index}`, name, note, category: 'Продукты' };
      });
      await route.fulfill({ json: { results: { added, created: [], unresolved: [] } } });
    });

    await page.goto(`/lists/${E2E_LIST_ID}`);
    const opener = page.getByRole('button', { name: lists.listPage.importFromText }).first();
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: copy.title });
    const button = (name: string | RegExp) =>
      dialog.getByRole('button', { name, exact: typeof name === 'string' });
    const rows = dialog.getByRole('listitem');
    await tabTo(page, dialog.getByRole('textbox', { name: copy.textLabel }));
    await page.keyboard.insertText(recipe.text);
    await tabTo(page, button(copy.review));
    await page.keyboard.press('Enter');

    await expect(dialog.getByText(copy.previewTitle)).toBeFocused();
    await expect(rows).toHaveCount(12);
    await snapshot(page, testInfo, `preview-${language}`);
    // A temperature without a word is no product: left out before the switch is touched.
    const heat = rows.filter({ hasText: copy.leftOut });
    await expect(heat).toHaveText([`180° (${copy.leftOut})`]);
    await expect(heat.getByRole('button')).toHaveCount(0);
    await heat.scrollIntoViewIfNeeded();
    await snapshot(page, testInfo, `temperature-${language}`);

    await tabTo(page, dialog.getByRole('switch', { name: copy.onlyIngredients }));
    await page.keyboard.press('Space');
    await expect(rows.filter({ hasText: copy.leftOut })).toHaveCount(6);
    for (const row of recipe.rows) await expect(rows.filter({ hasText: row })).toHaveCount(1);
    await expect(dialog.getByRole('status')).toHaveText(
      copy.previewCount.replace('{count}', '6').replace('{total}', '12')
    );
    // Nobody knows whether the line above the ingredients is a title: the person says so.
    const title = rows.nth(0);
    await expect(title).toContainText(copy.checkRow.replace('{text}', recipe.text.split('\n')[0]));
    await snapshot(page, testInfo, `switched-on-${language}`);
    await rows.nth(3).scrollIntoViewIfNeeded();
    await snapshot(page, testInfo, `ingredients-${language}`);

    await tabTo(page, title.getByRole('button', { name: new RegExp(`^${copy.leaveOut}: `) }));
    await page.keyboard.press('Enter');
    await expect(title).toContainText(copy.leftOut);

    const onion = rows.nth(5);
    await tabTo(page, onion.getByRole('button', { name: new RegExp(`^${copy.editRow}: `) }));
    await page.keyboard.press('Enter');
    const input = onion.getByLabel(copy.editLabel);
    await expect(input).toBeFocused();
    await input.selectText();
    await page.keyboard.insertText(recipe.edited);
    await onion.scrollIntoViewIfNeeded();
    await snapshot(page, testInfo, `edit-${language}`);
    // Enter closes the editor and stays on the row; it does not send the list.
    await page.keyboard.press('Enter');
    await expect(input).toHaveCount(0);
    await expect(onion.getByRole('button').first()).toBeFocused();

    const salt = rows.nth(7);
    await tabTo(page, salt.getByRole('button', { name: new RegExp(`^${copy.leaveOut}: `) }));
    await page.keyboard.press('Enter');
    await expect(salt).toContainText(copy.leftOut);
    await expect(
      salt.getByRole('button', { name: new RegExp(`^${copy.bringBack}: `) })
    ).toBeFocused();
    for (const control of await dialog.locator('.modal-body li button').all()) {
      expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    expect(imports).toEqual([]);
    expect(state.addItemRequests).toEqual([]);

    await tabTo(page, button(copy.import));
    await page.keyboard.press('Enter');
    await expect(dialog.getByText(copy.doneTitle)).toBeVisible();
    expect(imports.map(({ text }) => text)).toEqual([recipe.sent]);
    await snapshot(page, testInfo, `added-${language}`);
  });
}

const longLines: Record<Language, { name: string; line: string }> = {
  ru: { name: 'Молоко', line: `Молоко (${'фермерское, '.repeat(60)}${'ж'.repeat(400)}) 2 л` },
  en: { name: 'Milk', line: `Milk (${'from the farm, '.repeat(50)}${'w'.repeat(400)}) 2 l` },
  es: { name: 'Leche', line: `Leche (${'de la granja, '.repeat(50)}${'w'.repeat(400)}) 2 l` },
};
for (const language of ['ru', 'en', 'es'] as const) {
  test(`a card beside a line too long to be read keeps the whole line (${language}) @smoke`, async ({
    page,
  }, testInfo) => {
    const lists: Copy = JSON.parse(
      readFileSync(`src/i18n/messages/${language}/lists.json`, 'utf8')
    );
    const copy = lists.importModal;
    const { name, line } = longLines[language];
    await page.setViewportSize({ width: 375, height: 667 });
    await mockAuthenticatedShopping(page, []);
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: language, domain: 'localhost', path: '/' }]);
    const picture = { imageUrl: null, imageTextLocale: null, localizedImages: null };
    const card = {
      ...{ id: 'milk', name: 'Молоко', nameEn: 'Milk', nameEs: 'Leche', isCustom: false },
      ...picture,
      category: { id: 'dairy', name: 'Молочное', nameEn: 'Dairy', emoji: '', imageUrl: null },
      ...{ variants: [], match: 'words', matchedVariant: null },
    };
    await page.route('**/api/search?**', (route) => route.fulfill({ json: [card] }));
    await page.goto(`/lists/${E2E_LIST_ID}`);
    await page.getByRole('button', { name: lists.listPage.importFromText }).click();
    const dialog = page.getByRole('dialog', { name: copy.title });
    await dialog.getByRole('textbox', { name: copy.textLabel }).fill(line);
    await dialog.getByRole('button', { name: copy.review, exact: true }).click();
    const row = dialog.getByRole('listitem').first();
    await row.getByRole('button', { name: new RegExp(`^${copy.editRow}: `) }).click();
    await row.getByRole('button', { name: new RegExp(`^${name}`) }).click();
    const words = row.locator('p').first();
    await expect(words).toHaveText(`${name} — ${line}`);
    await words.evaluate((node) => node.scrollIntoView({ block: 'start' }));
    await snapshot(page, testInfo, `long-note-${language}`);
  });
}

// Stage 3: a quantity without a product, and a line whose quantity belongs to nobody for sure.
const unclear: Record<Language, { milk: string; moved: string; bread: string; shared: string }> = {
  ru: {
    milk: 'Молоко',
    moved: 'Молоко 2 |',
    bread: 'Хлеб 1 шт',
    shared: 'Кефир 2 л; 500 г, Сахар',
  },
  en: { milk: 'Milk', moved: 'Milk 2 |', bread: 'Bread 1 pc', shared: 'Kefir 2 l; 500 g, Sugar' },
  es: { milk: 'Leche', moved: 'Leche 2 |', bread: 'Pan 1 ud', shared: 'Kéfir 2 l; 500 g, Azúcar' },
};
for (const language of ['ru', 'en', 'es'] as const) {
  test(`a quantity without its product is shown before anything is sent (${language}) @smoke`, async ({
    page,
  }, testInfo) => {
    const lists: Copy = JSON.parse(
      readFileSync(`src/i18n/messages/${language}/lists.json`, 'utf8')
    );
    const copy = lists.importModal;
    const { milk, moved, bread, shared } = unclear[language];
    await page.setViewportSize({ width: 375, height: 667 });
    await mockAuthenticatedShopping(page, []);
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: language, domain: 'localhost', path: '/' }]);
    await page.route('**/api/search?**', (route) => route.fulfill({ json: [] }));
    const imports: Array<{ text: string; choices?: unknown }> = [];
    await page.route('**/api/lists/import-text', async (route) => {
      imports.push(route.request().postDataJSON());
      await route.fulfill({ json: { results: { added: [], created: [], unresolved: [] } } });
    });
    await page.goto(`/lists/${E2E_LIST_ID}`);
    await page.getByRole('button', { name: lists.listPage.importFromText }).click();
    const dialog = page.getByRole('dialog', { name: copy.title });
    const text = [milk, '2 |', bread, shared, '---'].join('\n');
    await dialog.getByRole('textbox', { name: copy.textLabel }).fill(text);
    await dialog.getByRole('button', { name: copy.review, exact: true }).click();

    const rows = dialog.getByRole('listitem');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText(`2 | (${copy.leftOut})`);
    await expect(rows.nth(1)).toContainText(copy.noProduct);
    await rows.nth(1).evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await snapshot(page, testInfo, `no-product-${language}`);

    await expect(rows.nth(3)).toContainText(copy.sharedLine);
    await expect(rows.nth(3)).not.toContainText(copy.divisionChecking);
    for (const words of await rows.nth(3).locator('p:has(.font-semibold)').allTextContents()) {
      expect(words.endsWith(` — ${shared}`)).toBe(true);
    }
    await rows.nth(3).evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await snapshot(page, testInfo, `shared-line-${language}`);

    await rows
      .nth(0)
      .getByRole('button', { name: new RegExp(`^${copy.editRow}: `) })
      .click();
    await rows.nth(0).getByLabel(copy.editLabel).fill(moved);
    await rows
      .nth(3)
      .getByRole('button', { name: new RegExp(`^${copy.splitParts}: `) })
      .click();
    await expect(rows).toHaveCount(5);
    await dialog.getByRole('button', { name: copy.import, exact: true }).click();
    await expect(dialog.getByText(copy.doneTitle)).toBeVisible();
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      text: [moved, bread, shared].join('\n'),
      choices: [
        { line: 2, part: 0 },
        { line: 2, part: 1 },
      ],
    });
  });
}
