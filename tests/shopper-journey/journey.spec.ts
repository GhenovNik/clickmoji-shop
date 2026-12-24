import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { shoppingPlan } from '../../scripts/lib/shopper-journey/catalogue.mjs';
import {
  PHONE,
  RELOADED_STEPS,
  snapshotName,
  STEP_HOLD_MS,
  STEP_REQUESTS,
  STEPS,
} from '../../scripts/lib/shopper-journey/plan.mjs';
import { readAccount, readHistory, readListItems, readLists, type StoredItem } from './database';
import { journey } from './journey';
import { installObserver, observeReload } from './observer';

type Step = keyof typeof STEP_REQUESTS;

const LIST_NAME = 'Ужин на пятницу';
const shopper = {
  name: 'Мария',
  email: `shopper-${journey.mark}@example.test`,
  password: `Journey-1-${randomUUID()}`,
};
const plan = shoppingPlan(journey.mark);
const picks = plan.flatMap(({ items }) => items);

const note = (entry: object) =>
  appendFileSync(
    join(journey.out, 'events.jsonl'),
    `${JSON.stringify({ at: Date.now(), ...entry })}\n`
  );

const pathOf = (url: string) => new URL(url).pathname;
/** A moment for the person who watches the recording. */
const pause = (page: Page, ms = 500) => page.waitForTimeout(ms);

/** The answer of the application's own server to one request of this page. */
function answerTo(page: Page, step: Step) {
  const { method, path } = STEP_REQUESTS[step];
  const answer = page
    .waitForResponse(
      (response) => response.request().method() === method && path.test(pathOf(response.url()))
    )
    .catch((error: Error) => {
      throw new Error(`no answer to the request ${method} ${path.source} (${error.message})`);
    });
  // When the step fails before it asks for the answer, its own error is the one to report.
  answer.catch(() => {});
  return answer;
}

async function typeInto(field: Locator, text: string) {
  await field.tap();
  await field.pressSequentially(text, { delay: 25 });
}

const navigation = (page: Page, name: string) =>
  page.getByRole('navigation').getByRole('link', { name, exact: true });
const listCard = (page: Page) => page.getByRole('link', { name: LIST_NAME });

test('the shopper registers, fills a list, shops, completes it and finds it in the history', async ({
  page,
  context,
}) => {
  const isForeign = (url: URL) =>
    /^(https?|wss?):$/.test(url.protocol) && url.host !== new URL(journey.origin).host;
  const refuse = (address: string) =>
    appendFileSync(journey.refused, `${JSON.stringify({ address, by: 'browser' })}\n`);
  await context.route(isForeign, async (route) => {
    refuse(route.request().url());
    await route.abort('blockedbyclient');
  });
  await context.routeWebSocket(isForeign, async (socket) => {
    refuse(socket.url());
    await socket.close();
  });

  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });

  await installObserver(page);
  const observe = async (step: Step) => {
    if (RELOADED_STEPS.includes(step))
      note({ type: 'visitor-navigation', step, ...(await observeReload(page)) });
  };

  let frames = 0;
  await page.screencast.start({
    size: { width: PHONE.width * PHONE.scale, height: PHONE.height * PHONE.scale },
    quality: 95,
    onFrame: ({ data, timestamp }) => {
      const file = `${String(++frames).padStart(6, '0')}.jpg`;
      writeFileSync(join(journey.out, 'frames', file), data);
      note({ type: 'frame', file, at: timestamp });
    },
  });

  let userId = '';
  let listId = '';

  const actions: Record<Step, () => Promise<object | void>> = {
    async register() {
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
      const link = page.locator('header').getByRole('link', { name: 'Регистрация', exact: true });
      // The link appears once the session is known; until then the providers mount the page again.
      await expect(link).toBeVisible();
      await pause(page, 1000);
      await link.tap();
      await expect(page).toHaveURL('/register');
      const fields = [
        [page.getByLabel('Имя (необязательно)'), shopper.name],
        [page.getByLabel('Электронная почта'), shopper.email],
        [page.getByLabel('Пароль', { exact: true }), shopper.password],
        [page.getByLabel('Подтвердите пароль'), shopper.password],
      ] as const;
      for (const [field, text] of fields) await typeInto(field, text);
      for (const [field, text] of fields) await expect(field).toHaveValue(text);
      await pause(page);
      const registered = answerTo(page, 'register');
      await page.locator('form button[type="submit"]').tap();
      const response = await registered;
      expect(response.status()).toBe(201);
      const answer = await response.json();
      expect(answer.requiresEmailVerification).toBe(false);

      // A failed sign-in would lead to /login; the session itself says who is signed in.
      await expect(page).toHaveURL('/');
      await expect(navigation(page, 'Аккаунт')).toBeVisible();
      const session = await (await page.request.get('/api/auth/session')).json();
      expect(session.user?.email).toBe(shopper.email);
      expect(session.user?.id).toBe(answer.user.id);
      expect(await readAccount(shopper.email)).toEqual([
        { id: answer.user.id, isGuest: false, role: 'USER' },
      ]);
      userId = answer.user.id;
      return { userId };
    },

    async list() {
      await navigation(page, 'Списки').tap();
      await expect(page.getByRole('heading', { name: 'Мои списки' })).toBeVisible();
      await expect(listCard(page)).toHaveCount(0);
      await page.getByRole('button', { name: 'Новый список' }).tap();
      const dialog = page.getByRole('dialog');
      await typeInto(dialog.getByPlaceholder('Название списка'), LIST_NAME);
      await pause(page);
      const created = answerTo(page, 'list');
      await dialog.getByRole('button', { name: 'Создать', exact: true }).tap();
      const response = await created;
      expect(response.ok()).toBe(true);
      const list = await response.json();
      expect(list.name).toBe(LIST_NAME);
      listId = list.id;
      await expect(dialog).toHaveCount(0);
      await expect(listCard(page)).toHaveCount(1);
      await expect(listCard(page)).toHaveAttribute('href', `/lists/${listId}`);
      await listCard(page).scrollIntoViewIfNeeded();
      return { listId };
    },

    async products() {
      await listCard(page).tap();
      await expect(page.getByRole('heading', { name: `Список «${LIST_NAME}» пуст` })).toBeVisible();
      await pause(page);
      for (const [index, { category, items }] of plan.entries()) {
        await page
          .getByRole('link', { name: index ? '+ Добавить товары' : 'Добавить товары', exact: true })
          .tap();
        await expect(page.getByRole('heading', { name: 'Выберите категорию' })).toBeVisible();
        const card = page.getByTestId('category-link').filter({ hasText: category });
        await expect(card).toBeVisible();
        await pause(page);
        await card.tap();
        await expect(page.getByRole('heading', { name: category })).toBeVisible();
        for (const { product, variant } of items) {
          const productCard = page
            .getByTestId('product-card')
            .filter({ has: page.getByText(product, { exact: true }) });
          await pause(page);
          if (variant) {
            await productCard
              .locator('..')
              .getByRole('button', { name: /^Варианты/ })
              .tap();
            const menu = page.getByRole('dialog', { name: `${product}: варианты` });
            await expect(menu).toBeVisible();
            await pause(page, 1000);
            await menu.getByTestId('variant-card').filter({ hasText: variant }).tap();
            await expect(menu).toHaveCount(0);
          } else await productCard.tap();
        }
        await expect(page.getByText(`Выбрано: ${items.length}`, { exact: true })).toBeVisible();
        await pause(page, 1000);
        const added = answerTo(page, 'products');
        await page.getByRole('button', { name: 'Добавить', exact: true }).tap();
        const response = await added;
        expect(response.ok()).toBe(true);
        expect(pathOf(response.url())).toBe(`/api/lists/${listId}/items`);
        await expect(page).toHaveURL(`/lists/${listId}`);
        await pause(page);
      }
      await expectListOnScreen(false);
    },

    async shop() {
      await navigation(page, 'Списки').tap();
      await pause(page);
      await listCard(page).tap();
      await expectListOnScreen(false);
      for (const { product } of picks) {
        await pause(page);
        const saved = answerTo(page, 'shop');
        await tick(product).tap();
        expect((await saved).ok()).toBe(true);
      }
      await expect(page.getByRole('button', { name: `Куплено (${picks.length})` })).toBeVisible();
      await pause(page, 1000);
      await page.reload();
      await expectListOnScreen(true);
      const stored = await readListItems(userId, listId);
      expect(sorted(stored)).toEqual(expectedItems(true));
      return { itemsAfterReload: stored };
    },

    async complete() {
      const completed = answerTo(page, 'complete');
      await page.getByRole('button', { name: '✓ Завершить покупку' }).tap();
      expect((await completed).ok()).toBe(true);
      await expect(page).toHaveURL('/history');
      await expect(page.getByRole('heading', { name: 'История покупок' })).toBeVisible();
    },

    async history() {
      // Opened again, as on another day: what is on the screen comes from the server.
      const loaded = answerTo(page, 'history');
      await page.reload();
      expect((await loaded).ok()).toBe(true);
      const entry = page.getByRole('button', { expanded: false }).filter({ hasText: LIST_NAME });
      await expect(entry).toHaveCount(1);
      await expect(entry).toContainText(`${picks.length} товара`);
      await pause(page, 1000);
      await entry.tap();
      const card = page
        .getByRole('button', { expanded: true })
        .filter({ hasText: LIST_NAME })
        .locator('..');
      await expect(card.getByText('✓', { exact: true })).toHaveCount(picks.length);
      const rows = card.locator('div.space-y-2 > div');
      await expect(rows).toHaveCount(picks.length);
      for (const { product, variant } of picks) {
        const row = rows.filter({ has: page.getByText(product, { exact: true }) });
        await expect(row).toHaveCount(1);
        for (const other of ['Красное', 'Зелёное'])
          await expect(row.getByText(other, { exact: true })).toHaveCount(
            other === variant ? 1 : 0
          );
      }
      await rows.last().scrollIntoViewIfNeeded();
    },
  };

  const tick = (product: string) =>
    page.getByRole('button', { name: `Куплено: ${product}`, exact: true });

  /** Exactly the chosen products are on the screen, with the variant, ticked or not. */
  async function expectListOnScreen(purchased: boolean) {
    await expect(page.getByRole('heading', { name: LIST_NAME })).toBeVisible();
    const rows = page.getByTestId('shopping-item');
    await expect(rows).toHaveCount(picks.length);
    for (const { product, variant } of picks) {
      const row = rows.filter({ has: page.getByText(product, { exact: true }) });
      await expect(row).toHaveCount(1);
      if (variant) await expect(row.getByText(variant, { exact: true })).toBeVisible();
      await expect(tick(product)).toHaveAttribute('aria-pressed', String(purchased));
    }
  }

  for (const step of STEPS as Step[]) {
    if (journey.breakStep === step) {
      const request = STEP_REQUESTS[step];
      await page.route(
        (url) => url.origin === journey.origin && request.path.test(url.pathname),
        async (route) => {
          if (route.request().method() !== request.method) return route.fallback();
          note({ type: 'broken-request', step, address: route.request().url() });
          return route.abort('failed');
        }
      );
    }
    note({ type: 'step', step, status: 'started' });
    const snapshot = snapshotName(step);
    try {
      const evidence = await actions[step]();
      expect(dialogs, 'the application showed an error window').toEqual([]);
      await pause(page, STEP_HOLD_MS);
      await observe(step);
      await page.screenshot({ path: join(journey.out, snapshot) });
      note({ type: 'step', step, status: 'passed', snapshot, evidence });
    } catch (error) {
      await pause(page, STEP_HOLD_MS).catch(() => {});
      await observe(step);
      const taken = await page.screenshot({ path: join(journey.out, snapshot) }).then(
        () => true,
        () => false
      );
      note({
        type: 'step',
        step,
        status: 'failed',
        ...(taken && { snapshot }),
        reason: [String(error), ...dialogs.map((text) => `The application said: ${text}`)].join(
          '\n'
        ),
      });
      await page.screencast.stop().catch(() => {});
      note({ type: 'end' });
      throw error;
    }
  }
  await page.screencast.stop();
  note({ type: 'end' });

  // The final word belongs to the database: this account, this list, nothing more and nothing less.
  const history = await readHistory(userId);
  const lists = await readLists(userId);
  const evidence = { userId, email: shopper.email, listId, history, lists };
  try {
    expect(new Set(history.map((row) => row.historyId)).size).toBe(1);
    for (const row of history)
      expect(row).toMatchObject({ listId, listName: LIST_NAME, isPurchased: true });
    expect(sorted(history)).toEqual(expectedItems(true));
    expect(
      history.map(({ productName, variantName }) => `${productName}/${variantName}`).sort()
    ).toEqual(picks.map(({ product, variant }) => `${product}/${variant}`).sort());
    expect(lists.filter((list) => list.id === listId)).toEqual([
      { id: listId, name: LIST_NAME, items: 0 },
    ]);
    expect(lists.every((list) => list.items === 0)).toBe(true);
    note({ type: 'database', status: 'passed', evidence });
  } catch (error) {
    note({ type: 'database', status: 'failed', evidence, reason: String(error) });
    throw error;
  }
});

function sorted(items: StoredItem[]) {
  return items
    .map(({ productId, variantId, isPurchased }) => ({ productId, variantId, isPurchased }))
    .sort((a, b) => a.productId.localeCompare(b.productId));
}

function expectedItems(isPurchased: boolean) {
  return sorted(picks.map(({ productId, variantId }) => ({ productId, variantId, isPurchased })));
}
