import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { chromium, expect, test, type Page } from '@playwright/test';
import bcrypt from 'bcryptjs';
import { photoFile, portraitFile } from '../../src/test/photo-files';

// AGE-2111. The own photo with the real session, the real routes, the image optimizer and a database:
// the ordinary browser tests replace the answers of the server.
const app = 'http://127.0.0.1:4138';
const password = 'Fixture-password-2026!';
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.GOOGLE_LINK_FIXTURE_DATABASE_URL! }),
});
const PHOTO = /^\/api\/account\/photo\/[\w-]{43}$/;

test.use({ viewport: { width: 375, height: 812 } });
test.afterAll(() => prisma.$disconnect());

type Person = { id: string; email: string };
let a: Person;
let b: Person;
const created: string[] = [];

test.beforeEach(async () => {
  const hash = await bcrypt.hash(password, 12);
  const person = (name: string) =>
    prisma.user.create({
      data: {
        email: `photo-${randomUUID()}@example.test`,
        name,
        password: hash,
        emailVerified: new Date(),
      },
      select: { id: true, email: true },
    }) as Promise<Person>;
  a = await person('Алиса');
  created.push(a.id);
  b = await person('Борис');
  created.push(b.id);
});
test.afterEach(() => prisma.user.deleteMany({ where: { id: { in: created.splice(0) } } }));

async function signIn(page: Page, { email }: Person) {
  await page.goto(`${app}/login`);
  await page.waitForLoadState('networkidle');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto(`${app}/account`);
  await expect(page.getByRole('main').getByText(email)).toBeVisible();
}

const openChoice = (page: Page) => page.getByRole('button', { name: 'Изменить аватар' }).click();

async function saveChoice(page: Page) {
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function savePhoto(page: Page, buffer: Buffer) {
  await openChoice(page);
  await page
    .getByTestId('avatar-file')
    .setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer });
  await expect(page.getByTestId('avatar-preview').locator('img')).toHaveAttribute('src', /^blob:/);
  await saveChoice(page);
}

const imageOf = async ({ id }: Person) =>
  (await prisma.user.findUniqueOrThrow({ where: { id } })).image!;

/** What the browser itself gets, with its cookies, its HTTP cache and its service worker. */
const ask = (page: Page, path: string) =>
  page.evaluate(async (address) => {
    const answer = await fetch(address);
    return { status: answer.status, bytes: (await answer.arrayBuffer()).byteLength };
  }, path);

const optimizer = (path: string) => `/_next/image?url=${encodeURIComponent(path)}&w=128&q=75`;

/** The picture is really drawn; a failed one is replaced by a character. */
async function expectDrawn(page: Page, scope: ReturnType<Page['locator']>, path: string) {
  const picture = scope.locator(`img[src$="${path}"]`);
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.evaluate((node: HTMLImageElement) => node.naturalWidth))
    .toBe(512);
}

test('a photo is kept, replaced and removed by a character', async ({ page }) => {
  await signIn(page, a);
  await savePhoto(page, await portraitFile());
  const first = await imageOf(a);
  expect(first).toMatch(PHOTO);

  await page.reload();
  await expectDrawn(page, page.getByRole('main'), first);
  await openChoice(page);
  await expectDrawn(page, page.getByTestId('avatar-preview'), first);
  await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(page.getByRole('radio')).toHaveCount(12);
  await page.getByRole('button', { name: 'Отмена' }).click();

  await savePhoto(page, await photoFile({ width: 700, height: 500, colour: '#208040' }));
  const second = await imageOf(a);
  expect(second).toMatch(PHOTO);
  expect(second).not.toBe(first);
  expect(await ask(page, first)).toEqual({ status: 404, bytes: 0 });
  expect((await ask(page, second)).status).toBe(200);

  await openChoice(page);
  await page.getByRole('radio').first().check();
  await saveChoice(page);
  expect(await ask(page, second)).toEqual({ status: 404, bytes: 0 });
  expect(await imageOf(a)).toMatch(/^\/avatars\//);
  expect(await prisma.userAvatarPhoto.count({ where: { userId: a.id } })).toBe(0);
});

test('nobody else reads the photo, directly or through the optimizer', async ({
  page,
  browser,
}) => {
  await signIn(page, a);
  await savePhoto(page, await portraitFile());
  const path = await imageOf(a);
  expect((await ask(page, path)).status).toBe(200);
  // Not even for the owner: what the optimizer has made is kept and served without a session.
  expect((await ask(page, optimizer(path))).status).toBe(400);
  expect((await ask(page, optimizer(app + path))).status).toBe(400);
  for (const detour of [
    `/_next/static/media/../../..${path}`,
    `/_next/static/media/%2e%2e/%2e%2e/%2e%2e${path}`,
    `/_next/static/media/..%2F..%2F..${path.replaceAll('/', '%2F')}`,
    `/avatars/..${path.replaceAll('/', '%2F')}.webp`,
    `/icons/icon-192.png/../..${path}`,
    `${path}?a=1`,
  ]) {
    const { status } = await ask(page, optimizer(detour));
    expect(status, detour).toBeGreaterThanOrEqual(400);
    expect(status, detour).toBeLessThan(500);
  }
  // The pictures that the site ships are not closed with it.
  for (const shipped of ['/icons/icon-192.png', '/apple-touch-icon.png', '/avatars/apple.webp'])
    expect((await ask(page, optimizer(shipped))).status, shipped).toBe(200);

  const other = await browser.newContext();
  const theirs = await other.newPage();
  await theirs.goto(`${app}/login`);
  expect(await ask(theirs, path)).toEqual({ status: 404, bytes: 0 });
  await signIn(theirs, b);
  expect(await ask(theirs, path)).toEqual({ status: 404, bytes: 0 });
  expect((await ask(theirs, optimizer(path))).status).toBe(400);
  await other.close();
});

test('a body over the limit is refused by the running server', async ({ page }) => {
  await signIn(page, a);
  await savePhoto(page, await portraitFile());
  const path = await imageOf(a);
  const status = await page.evaluate(
    async () =>
      (
        await fetch('/api/account/photo', {
          method: 'PUT',
          body: new Uint8Array(1024 * 1024 + 1),
        })
      ).status
  );
  expect(status).toBe(413);
  expect(await imageOf(a)).toBe(path);
  expect((await ask(page, path)).status).toBe(200);
});

test('the next person at the same browser does not get the photo', async () => {
  // Playwright turns the back/forward cache off, and people have it.
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL,
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      locale: 'ru-RU',
    });
    const page = await context.newPage();
    await signIn(page, a);
    // The application registers its worker only in a production build.
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    await savePhoto(page, await portraitFile());
    const path = await imageOf(a);
    await page.reload();
    await expectDrawn(page, page.getByRole('main'), path);
    // Two entries in the history of the tab: the page of A and the address of the photo itself.
    const entry = () => page.evaluate(() => history.length);
    const accountEntry = await entry();
    expect((await page.goto(app + path))!.status()).toBe(200);
    const photoEntry = await entry();
    await page.goto(`${app}/account`);
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page).not.toHaveURL(/\/account$/);
    await page.waitForLoadState('networkidle');
    expect(await ask(page, path)).toEqual({ status: 404, bytes: 0 });

    await signIn(page, b);
    expect(await ask(page, path)).toEqual({ status: 404, bytes: 0 });
    const kept = await page.evaluate(async () => {
      const names = await caches.keys();
      const all = await Promise.all(
        names.map(async (name) => (await (await caches.open(name)).keys()).map(({ url }) => url))
      );
      return all.flat();
    });
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.filter((url) => url.includes('/photo'))).toEqual([]);

    // Straight to the entry: the page of the sign-in between them sends a signed-in person away.
    let position = await entry();
    const goBackTo = async (target: number) => {
      const loaded = page.waitForEvent('framenavigated');
      await page.evaluate((steps) => history.go(steps), target - position).catch(() => {});
      await loaded;
      await page.waitForLoadState('networkidle');
      position = target;
    };
    const answer = page.waitForResponse(app + path);
    await goBackTo(photoEntry);
    // The answer has no body, so Chromium shows its own page; the request says what was asked.
    expect((await answer).status()).toBe(404);

    await goBackTo(accountEntry);
    expect(page.url()).toBe(`${app}/account`);
    await expect(page.getByRole('main').getByText(b.email)).toBeVisible();
    await expect(page.getByText(a.email)).toHaveCount(0);
    await expect(page.locator(`img[src$="${path}"]`)).toHaveCount(0);
    expect(await ask(page, path)).toEqual({ status: 404, bytes: 0 });
  } finally {
    await browser.close();
  }
});
