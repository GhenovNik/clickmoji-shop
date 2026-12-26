import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { expect, test, type Page } from '@playwright/test';
import bcrypt from 'bcryptjs';

// AGE-2111. The name in the header with the real session of next-auth and a database: the ordinary
// browser tests replace the session endpoint. It is here because this configuration has both.
const app = 'http://127.0.0.1:4138';
const password = 'Fixture-password-2026!';
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.GOOGLE_LINK_FIXTURE_DATABASE_URL! }),
});
let id: string;
const created: string[] = [];

test.use({ viewport: { width: 1280, height: 800 } });
test.afterAll(() => prisma.$disconnect());

test.beforeEach(async ({ page }) => {
  const email = `name-${randomUUID()}@example.test`;
  const user = await prisma.user.create({
    data: {
      email,
      name: 'Алиса',
      password: await bcrypt.hash(password, 12),
      emailVerified: new Date(),
    },
  });
  id = user.id;
  created.push(id);
  await page.context().route('**/*', (route) => {
    const allowed = new URL(route.request().url()).origin === app;
    return allowed ? route.continue() : route.abort();
  });
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto('/account');
  await expect(inHeader(page)).toHaveText('Алиса');
  // Another document, or a page that was mounted again, does not have this mark.
  await page.getByRole('heading', { level: 1 }).evaluate((node) => (node.id = 'same-page'));
});
test.afterEach(() => prisma.user.deleteMany({ where: { id: { in: created.splice(0) } } }));

const inHeader = (page: Page) =>
  page
    .locator('header')
    .getByRole('link', { name: 'Аккаунт' })
    .locator('span')
    .filter({ visible: true });

async function saveName(page: Page, name: string) {
  await page.getByRole('button', { name: 'Редактировать профиль' }).click();
  await page.getByLabel('Имя', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('main').getByText(name, { exact: true })).toBeVisible();
  await expect(page.getByText('Имя сохранено.')).toBeVisible();
}

async function expectSamePageSignedIn(page: Page, name: string) {
  await expect(page.locator('h1#same-page')).toBeVisible();
  await expect(page.getByText('Имя сохранено.')).toBeVisible();
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
  await expect(page.locator('header').getByRole('button', { name: 'Выйти' })).toBeVisible();
  expect((await prisma.user.findUniqueOrThrow({ where: { id } })).name).toBe(name);
}

test('a saved name is in the wide header at once', async ({ page }) => {
  await saveName(page, 'Мария');
  await expect(inHeader(page)).toHaveText('Мария');
  await expectSamePageSignedIn(page, 'Мария');
  // The sheet starts from the new name, and a second change is shown as well.
  await saveName(page, 'Мария Лебедева');
  await expect(inHeader(page)).toHaveText('Мария Лебедева');
  await expectSamePageSignedIn(page, 'Мария Лебедева');
  await page.reload();
  await expect(inHeader(page)).toHaveText('Мария Лебедева');
});

for (const [how, status] of [
  ['fails', 500],
  ['does not answer', null],
] as const) {
  test(`a refresh of the session that ${how} takes nothing away`, async ({ page }) => {
    let asked = 0;
    await page.route('**/api/auth/session', async (route) => {
      asked += 1;
      if (status) await route.fulfill({ status, json: {} });
    });
    await saveName(page, 'Мария');
    await expect.poll(() => asked).toBe(1);
    await expect(inHeader(page)).toHaveText('Алиса');
    await expectSamePageSignedIn(page, 'Мария');
    // Everything can still be used, and the next page has the name.
    await page.getByRole('button', { name: 'Вход и пароль' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.unroute('**/api/auth/session');
    await page.reload();
    await expect(inHeader(page)).toHaveText('Мария');
  });
}

test('a name put into a session update does not reach the token', async ({ page }) => {
  const forged = { name: 'Чужое имя', role: 'ADMIN', user: { name: 'Чужое имя', role: 'ADMIN' } };
  const { csrfToken } = await (await page.request.get('/api/auth/csrf')).json();
  const update = await page.request.post('/api/auth/session', {
    data: { csrfToken, data: forged },
  });
  expect(update.status()).toBe(200);
  const read = await page.request.get('/api/auth/session');
  for (const answer of [update, read]) {
    expect((await answer.json()).user).toMatchObject({ id, name: 'Алиса', role: 'USER' });
  }
  await page.reload();
  await expect(inHeader(page)).toHaveText('Алиса');
});
