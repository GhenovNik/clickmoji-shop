import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { LOCALE_COOKIE, type Locale } from '../../src/i18n/config';
import type { Messages } from '../../src/i18n/messages';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import {
  createPerson,
  disposableDatabaseUrl,
  FAMILY_PASSWORD as PASSWORD,
} from './fixtures/family-db';
import {
  ADMIN_ONLY,
  OFF,
  ON,
  OTHER_VALUE,
  PICTURES_DB_ENV,
  pictureFile,
  startFakeGoogle,
  type ProductPicture,
} from './fixtures/personal-pictures-servers';

// AGE-2098, AC-10, AC-13, AC-14 and INV-3 in a browser with real sessions, real servers, a real
// database and a fake Google. Started by playwright.personal-pictures.config.ts only.
// PERSONAL_PICTURES_E2E_SHOTS names a folder for the screenshots, PERSONAL_PICTURES_E2E_VIDEO one
// for the recording of the journey.
base.skip(!process.env[PICTURES_DB_ENV], 'Needs playwright.personal-pictures.config.ts');

const PARTS = ['account', 'api', 'catalog', 'common', 'nav'] as const;
const messagesOf = (locale: Locale) =>
  Object.fromEntries(
    PARTS.map((part) => [
      part,
      JSON.parse(
        readFileSync(path.join(process.cwd(), `src/i18n/messages/${locale}/${part}.json`), 'utf8')
      ),
    ])
  ) as Pick<Messages, (typeof PARTS)[number]>;
const ALL = { ru: messagesOf('ru'), en: messagesOf('en'), es: messagesOf('es') };
const ru = ALL.ru;
const words = ru.catalog.personalPicture;

const shots = process.env.PERSONAL_PICTURES_E2E_SHOTS;
const videos = process.env.PERSONAL_PICTURES_E2E_VIDEO;

type Google = Awaited<ReturnType<typeof startFakeGoogle>>;
type Shop = { categoryId: string };
type Person = { id: string; email: string; listId: string; address: string };

const dataUrl = async (name: ProductPicture) =>
  `data:image/webp;base64,${readFileSync(pictureFile(name)).toString('base64')}`;

const test = base.extend<{ shopper: Person }, { db: PrismaClient; shop: Shop; google: Google }>({
  db: [
    async ({}, use) => {
      const db = new PrismaClient({
        adapter: createPrismaPgAdapter(
          disposableDatabaseUrl(PICTURES_DB_ENV, process.env[PICTURES_DB_ENV])
        ),
      });
      await use(db);
      await db.$disconnect();
    },
    { scope: 'worker' },
  ],
  google: [
    async ({}, use) => {
      const google = await startFakeGoogle();
      await use(google);
      await google.close();
    },
    { scope: 'worker' },
  ],
  shop: [
    async ({ db }, use) => {
      // Paid AI is allowed in this disposable database, as some time after `open`.
      await db.$executeRaw`
        INSERT INTO image_ai_call_place (id, fenced, "acceptFrom", "openedFor")
        VALUES (1, true, now() AT TIME ZONE 'UTC' - interval '1 minute', ai_database_identity())
        ON CONFLICT (id) DO UPDATE SET fenced = true, "acceptFrom" = EXCLUDED."acceptFrom",
          "openedFor" = EXCLUDED."openedFor", "callId" = NULL, "expiresAt" = NULL`;
      let category = await db.category.findFirst({ where: { name: 'Продукты' } });
      category ??= await db.category.create({
        data: {
          name: 'Продукты',
          nameEn: 'Groceries',
          nameEs: 'Comestibles',
          emoji: '',
          order: 1,
          products: {
            create: await Promise.all(
              (
                [
                  ['Яблоко', 'Apple', 'Manzana', 'apple'],
                  ['Хлеб', 'Bread', 'Pan', 'bread'],
                  ['Молоко', 'Milk', 'Leche', 'milk'],
                ] as const
              ).map(async ([name, nameEn, nameEs, picture]) => ({
                name,
                nameEn,
                nameEs,
                emoji: '',
                isGlobal: true,
                imageUrl: await dataUrl(picture),
              }))
            ),
          },
        },
      });
      await use({ categoryId: category.id });
    },
    { scope: 'worker' },
  ],
  context: async ({ browser }, use, info) => {
    const recorded = videos && info.title.startsWith('recorded:');
    const context = await newContext(browser, recorded ? videos : undefined);
    await use(context);
    await context.close();
  },
  shopper: async ({ db, shop, context, google }, use) => {
    Object.assign(google, { answer: 'picture', picture: 'honey', hold: null });
    // The whole site has one place for a picture call, and the test before may have left its call
    // running: a press made meanwhile is answered «busy».
    await expect
      .poll(async () => {
        const [place] = await db.$queryRaw<{ callId: string | null }[]>`
          SELECT "callId" FROM image_ai_call_place WHERE id = 1`;
        return place?.callId ?? null;
      }, DRAWN)
      .toBeNull();
    await use(await signedIn(db, shop, context));
  },
});

async function newContext(browser: Browser, video?: string, serviceWorkers?: 'allow') {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    screen: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
    baseURL: ON,
    locale: 'ru',
    serviceWorkers: serviceWorkers ?? 'block',
    ...(video && { recordVideo: { dir: video, size: { width: 375, height: 812 } } }),
  });
  await context.addCookies([{ name: LOCALE_COOKIE, value: 'ru', url: ON }]);
  // Nothing outside this machine.
  await context.route(
    (url) =>
      ![ON, OFF, ADMIN_ONLY, OTHER_VALUE].includes(url.origin) && url.protocol.startsWith('http'),
    (route) => route.abort()
  );
  return context;
}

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

async function signedIn(
  db: PrismaClient,
  shop: Shop,
  context: BrowserContext,
  role: 'USER' | 'ADMIN' = 'USER'
): Promise<Person> {
  const person = await createPerson(db, 'Анна');
  if (role === 'ADMIN') await db.user.update({ where: { id: person.id }, data: { role } });
  const list = await db.list.create({ data: { userId: person.id, name: 'Дом', isActive: true } });
  await signIn(context, person.email);
  return {
    id: person.id,
    email: person.email,
    listId: list.id,
    address: `/categories/${shop.categoryId}/products?listId=${list.id}`,
  };
}

/** A wait that the test ends. */
function held(google: Google) {
  let release = () => {};
  google.hold = new Promise<void>((resolve) => {
    release = () => {
      google.hold = null;
      resolve();
    };
  });
  return release;
}

const dialog = (page: Page) => page.getByRole('dialog');
const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole('button', { name, exact: typeof name === 'string' });
const nameField = (page: Page, t = ru) =>
  dialog(page).getByRole('textbox', { name: t.catalog.personalPicture.nameLabel, exact: true });
const resultName = (page: Page, t = ru) =>
  dialog(page).getByRole('textbox', {
    name: t.catalog.personalPicture.resultNameLabel,
    exact: true,
  });
const picture = (page: Page) => dialog(page).locator('img[src*="/api/personal-emoji/"]');

async function openWindow(page: Page, t = ru) {
  // The page is mounted again when the session is known, which closes a window opened before.
  await expect(button(page, t.nav.logout)).toBeVisible();
  await button(page, new RegExp(`${t.catalog.products.addOwn}$`)).click();
  await expect(dialog(page)).toBeVisible();
}
async function openPictures(page: Page, t = ru, entry = t.catalog.personalPicture.entry) {
  await openWindow(page, t);
  await button(dialog(page), entry).click();
}
async function createByName(page: Page, name: string, t = ru) {
  await nameField(page, t).fill(name);
  await button(dialog(page), t.catalog.personalPicture.create).click();
}
/** The server takes seconds to make the stored picture, more on a cold start. */
const DRAWN = { timeout: 60_000 };
const loaded = (image: Locator) =>
  expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
const drawnResult = (page: Page) => expect(picture(page)).toBeVisible(DRAWN);

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(shots, `${name}.png`), animations: 'disabled' });
}

/** Nothing of the window goes sideways, and every control of it is as large as a finger. */
async function expectFits(page: Page, state: string) {
  const bad = await page.evaluate(() => {
    const found: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) found.push('the page scrolls sideways');
    const window_ = document.querySelector('[role="dialog"]')!;
    const edge = window_.getBoundingClientRect();
    for (const element of [window_, ...window_.querySelectorAll('*')]) {
      if (element.closest('.sr-only, [hidden]')) continue;
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      const name = `${element.tagName} ${element.textContent?.slice(0, 30)}`;
      if (box.right > edge.right + 1 || box.left < edge.left - 1) found.push(`outside: ${name}`);
      const style = getComputedStyle(element);
      const clips =
        style.overflowX !== 'visible' && !['INPUT', 'TEXTAREA'].includes(element.tagName);
      if (clips && element.scrollWidth > element.clientWidth + 1) found.push(`cut: ${name}`);
      if (element.matches('a, button, input:not([type="file"]), textarea') && box.height < 43.5) {
        found.push(`small (${Math.round(box.height)}px): ${name}`);
      }
    }
    return found;
  });
  expect(bad, state).toEqual([]);
}

/** The main button can be reached and nothing covers it. */
async function expectReachable(page: Page, control: Locator, state: string) {
  // Scrolled again on every try: the window may still be moving into its place.
  await expect(async () => {
    await control.scrollIntoViewIfNeeded();
    await expect(control, state).toBeInViewport({ ratio: 1, timeout: 500 });
  }).toPass({ timeout: 15_000 });
  const covered = await control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return !element.contains(top);
  });
  expect(covered, state).toBe(false);
}

const textSize = (page: Page, percent: number) =>
  page.evaluate((size) => {
    document.documentElement.style.fontSize = size;
  }, `${percent}%`);

test('recorded: a picture by a name, closed during the wait, saved and seen', async ({
  page,
  db,
  google,
  shopper,
}) => {
  await page.goto(shopper.address);
  await openWindow(page);
  await expect(button(dialog(page), words.entry)).toBeVisible();
  await shoot(page, 'ru-375-100-01-window');
  await button(dialog(page), words.entry).click();
  await nameField(page).fill('Мёд акациевый');
  await expect(
    dialog(page).getByText(words.attemptsLeft.replace('{left}', '3').replace('{limit}', '3'))
  ).toBeVisible();
  await expect(picture(page)).toHaveCount(0);
  expect(google.asked).toBe(0);
  await shoot(page, 'ru-375-100-02-form-name');

  const release = held(google);
  const before = google.asked;
  await button(dialog(page), words.create).click();
  await expect(dialog(page).getByText(words.drawingClose)).toBeVisible();
  await expect(nameField(page)).toHaveAttribute('readonly', '');
  await shoot(page, 'ru-375-100-03-drawing');
  await button(dialog(page), ru.common.close).click();
  await expect(dialog(page)).toHaveCount(0);
  await openWindow(page);
  await expect(button(dialog(page), words.entryRunning)).toBeVisible();
  await shoot(page, 'ru-375-100-04-window-drawing');
  release();
  await button(dialog(page), words.entryDraft).click(DRAWN);
  await loaded(picture(page));
  await expect(resultName(page)).toHaveValue('Мёд акациевый');
  expect(google.asked - before).toBe(1);
  await shoot(page, 'ru-375-100-05-result');

  await button(dialog(page), words.save).click();
  await expect(
    dialog(page).getByText(words.saved.replace('{name}', 'Мёд акациевый'))
  ).toBeVisible();
  await shoot(page, 'ru-375-100-06-saved');
  await button(dialog(page), words.addToList).click();
  await expect(dialog(page).getByRole('link', { name: ru.catalog.search.openList })).toBeVisible();
  await shoot(page, 'ru-375-100-07-added');
  await button(dialog(page), words.done).click();
  await expect(dialog(page)).toHaveCount(0);

  const [product, ...more] = await db.product.findMany({ where: { createdById: shopper.id } });
  expect(more).toEqual([]);
  expect(product.isGlobal).toBe(false);
  const card = page.locator(`[data-product-id="${product.id}"]`);
  await expect(card.locator(`img[src*="${product.imageUrl}"]`)).toBeVisible();
  await loaded(card.locator('img'));
  await shoot(page, 'ru-375-100-08-category');

  await card.locator('..').getByTitle(ru.catalog.shared.addFavorite).click();
  await expect.poll(() => db.favorite.count({ where: { userId: shopper.id } })).toBe(1);
  await page.goto('/categories/favorites');
  await loaded(page.locator(`img[src*="${product.imageUrl}"]`));
  await shoot(page, 'ru-375-100-09-favorites');
  await page.goto(`/lists/${shopper.listId}`);
  await loaded(page.locator(`img[src*="${product.imageUrl}"]`).first());
  await shoot(page, 'ru-375-100-10-list');
});

/** A draft that is saved through the screen, for the tests of who may see it. */
async function savePicture(page: Page, db: PrismaClient, person: Person, name: string) {
  await page.goto(person.address);
  await openPictures(page);
  await createByName(page, name);
  await drawnResult(page);
  await button(dialog(page), words.save).click();
  await expect(dialog(page).getByText(words.saved.replace('{name}', name))).toBeVisible();
  return db.product.findFirstOrThrow({ where: { createdById: person.id, name } });
}

test('a picture is given to its owner only and is kept by no cache', async ({
  browser,
  page,
  db,
  shop,
  shopper,
}) => {
  const product = await savePicture(page, db, shopper, 'Мёд липовый');
  const address = product.imageUrl!;
  const token = address.split('/').at(-1)!;
  const favorite = await db.favorite.create({
    data: { userId: shopper.id, productId: product.id },
  });
  expect(favorite.productId).toBe(product.id);

  const owned = await page.context().request.get(address);
  expect(owned.status()).toBe(200);
  expect(owned.headers()['content-type']).toBe('image/webp');
  expect(owned.headers()['cache-control']).toBe('private, no-store');
  expect((await owned.body()).length).toBeGreaterThan(100);

  const answers = (context: BrowserContext) =>
    Promise.all(
      [
        `/api/products?categoryId=${shop.categoryId}`,
        `/api/search?q=${encodeURIComponent('Мёд липовый')}&locale=ru`,
        '/api/favorites',
        '/api/account/export',
        `/categories/${shop.categoryId}/products`,
      ].map(async (url) => (await context.request.get(url)).text())
    );
  // The owner is told the address, so the requests below would show it to the others.
  expect((await answers(page.context())).join('')).toContain(token);

  const other = await newContext(browser);
  await signedIn(db, shop, other);
  const admin = await newContext(browser);
  await signedIn(db, shop, admin, 'ADMIN');
  const guest = await newContext(browser);
  expect((await guest.request.post('/api/auth/guest')).ok()).toBe(true);
  const nobody = await newContext(browser);
  for (const [who, context] of Object.entries({ other, admin, guest, nobody })) {
    const refused = await context.request.get(address);
    expect(refused.status(), who).toBe(404);
    expect((await refused.body()).length, who).toBe(0);
    expect((await answers(context)).join(''), who).not.toContain(token);
  }
  for (const context of [page.context(), other, nobody]) {
    const optimized = await context.request.get(
      `/_next/image?url=${encodeURIComponent(address)}&w=64&q=75`
    );
    expect(optimized.status()).toBeGreaterThanOrEqual(400);
  }
  await Promise.all([other, admin, guest, nobody].map((context) => context.close()));

  // With the service worker that the site installs.
  const phone = await newContext(browser, undefined, 'allow');
  await signIn(phone, shopper.email);
  const tab = await phone.newPage();
  tab.on('console', (message) => console.log(message.text()));
  await tab.goto(shopper.address);
  // The site registers it on `load`, which may have passed before the page was hydrated, so the
  // test registers the same file itself.
  await tab.evaluate(async () => {
    console.log('REGISTERED BY SITE', (await navigator.serviceWorker.getRegistrations()).length);
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  await tab.reload();
  await loaded(tab.locator(`img[src*="${address}"]`));
  const cached = await tab.evaluate(async () => {
    const urls: string[] = [];
    for (const key of await caches.keys()) {
      for (const request of await (await caches.open(key)).keys()) urls.push(request.url);
    }
    return urls;
  });
  expect(cached.length).toBeGreaterThan(0);
  expect(cached.filter((url) => url.includes('personal-emoji'))).toEqual([]);
  await expect(tab.locator(`img[src*="/_next/image"][src*="personal-emoji"]`)).toHaveCount(0);
  await phone.close();
});

test('the switch stops new pictures only', async ({ browser, page, db, shop, shopper }) => {
  await savePicture(page, db, shopper, 'Мёд гречишный');
  await page.goto(shopper.address);
  await openPictures(page);
  await createByName(page, 'Мёд цветочный');
  await drawnResult(page);
  await expect(resultName(page)).toHaveValue('Мёд цветочный');

  // The same person on the servers where the switch is absent.
  await page.goto(`${OFF}${shopper.address}`);
  await loaded(page.locator('img[src*="/api/personal-emoji/"]').first());
  await openPictures(page, ru, words.entryDraft);
  await expect(button(dialog(page), words.another)).toHaveCount(0);
  await expect(button(dialog(page), words.change)).toHaveCount(0);
  await loaded(picture(page));
  await shoot(page, 'ru-375-100-30-switch-off-draft');
  await button(dialog(page), words.save).click();
  await expect(
    dialog(page).getByText(words.saved.replace('{name}', 'Мёд цветочный'))
  ).toBeVisible();
  await button(dialog(page), words.done).click();
  await openWindow(page);
  await expect(dialog(page).getByRole('button', { name: words.entry })).toHaveCount(0);
  await expect(dialog(page).getByRole('button', { name: words.entryDraft })).toHaveCount(0);
  await shoot(page, 'ru-375-100-31-switch-off-window');

  const admin = await newContext(browser);
  const boss = await signedIn(db, shop, admin, 'ADMIN');
  const seen = async (context: BrowserContext, origin: string, person: Person) => {
    const tab = await context.newPage();
    const asked = tab.waitForResponse((response) => response.url().endsWith('/api/personal-emoji'));
    await tab.goto(`${origin}${person.address}`);
    await openWindow(tab);
    const { enabled } = await (await asked).json();
    await expect(dialog(tab).getByRole('button', { name: words.entry })).toHaveCount(
      enabled ? 1 : 0
    );
    await tab.close();
    return enabled;
  };
  expect(await seen(page.context(), ADMIN_ONLY, shopper)).toBe(false);
  expect(await seen(admin, ADMIN_ONLY, boss)).toBe(true);
  expect(await seen(page.context(), OTHER_VALUE, shopper)).toBe(false);
  expect(await seen(admin, OTHER_VALUE, boss)).toBe(false);
  expect(await seen(admin, OFF, boss)).toBe(false);
  expect(await seen(page.context(), ON, shopper)).toBe(true);
  await admin.close();
});

test('a photo is reduced in the browser and nothing but the request gets it', async ({
  page,
  db,
  google,
  shopper,
}) => {
  // As a phone held upright stores it: the pixels lie on their side and EXIF turns them.
  const photo = await sharp(pictureFile('zucchini'))
    .flatten({ background: '#ffffff' })
    .resize(2000, 1500, { fit: 'contain', background: '#ffffff' })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const file = init?.body instanceof FormData ? init.body.get('photo') : null;
      if (file instanceof File) {
        const { width, height } = await createImageBitmap(file, { imageOrientation: 'none' });
        const text = await file.text();
        Object.assign(window, {
          sent: {
            width,
            height,
            size: file.size,
            type: file.type,
            name: file.name,
            exif: text.includes('Exif'),
          },
        });
      }
      return original(input, init);
    };
  });
  const tracked: string[] = [];
  page.on('request', (request) => tracked.push(request.url()));
  await page.goto(shopper.address);
  await openPictures(page);
  await button(dialog(page), words.byPhoto).click();
  await expect(dialog(page).getByText(/ClickMoji не хранит фото/)).toBeVisible();
  await shoot(page, 'ru-375-100-11-form-photo-empty');
  await page.getByTestId('personal-photo-file').setInputFiles({
    name: 'IMG_secret_name.jpg',
    mimeType: 'image/jpeg',
    buffer: photo,
  });
  await expect(dialog(page).getByRole('img', { name: words.photoAlt })).toBeVisible();
  await dialog(page).getByLabel(words.hintLabel).fill('секретная подсказка');
  await shoot(page, 'ru-375-100-12-form-photo-chosen');
  const before = google.asked;
  const seen = google.photos.length;
  google.picture = 'zucchini';
  await button(dialog(page), words.create).click();
  await expect(resultName(page)).toHaveValue('', DRAWN);
  expect(google.asked - before).toBe(1);
  const sent = await page.evaluate(() => (window as unknown as { sent: object }).sent);
  expect(sent).toMatchObject({
    width: 768,
    height: 1024,
    type: 'image/jpeg',
    name: 'photo.jpg',
    exif: false,
  });
  expect((sent as { size: number }).size).toBeLessThan(900_000);
  const arrived = await sharp(google.photos[seen]).metadata();
  expect([arrived.width, arrived.height]).toEqual([768, 1024]);
  await expect(button(dialog(page), words.save)).toBeDisabled();
  await expect(dialog(page).getByText(words.nameNeeded)).toBeVisible();
  await shoot(page, 'ru-375-100-13-result-photo');

  const kept = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }])
  );
  expect(kept).not.toContain('секретная');
  expect(kept).not.toContain('IMG_secret');
  expect(tracked.join(' ')).not.toContain('IMG_secret');
  const posts = tracked.filter((url) => new URL(url).pathname.startsWith('/api/funnel'));
  expect(posts).toEqual([]);

  // Another variant is the same photo again, as a new press.
  google.picture = 'honey';
  await button(dialog(page), words.another).click();
  await loaded(picture(page));
  await expect.poll(() => google.asked - before).toBe(2);
  // The name stays locked until the new picture has come.
  await expect(resultName(page)).toBeEditable(DRAWN);
  await resultName(page).fill('Кабачок');
  await button(dialog(page), words.save).click();
  await expect(dialog(page).getByText(words.saved.replace('{name}', 'Кабачок'))).toBeVisible();
  expect(await db.personalEmojiAttempt.count({ where: { userId: shopper.id } })).toBe(2);
});

test('lost answers of a press and of a save make one payment and one product', async ({
  page,
  db,
  google,
  shopper,
}) => {
  await page.goto(shopper.address);
  await openPictures(page);
  const before = google.asked;
  let cut = 0;
  await page.route('**/api/personal-emoji', async (route) => {
    if (route.request().method() !== 'POST' || cut) return route.fallback();
    cut += 1;
    // The server does all of its work; only the answer is lost.
    await route.fetch();
    await route.abort('connectionreset');
  });
  await createByName(page, 'Мёд горный');
  await drawnResult(page);
  await loaded(picture(page));
  expect(cut).toBe(1);
  expect(google.asked - before).toBe(1);

  let lostSaves = 0;
  await page.route('**/api/personal-emoji/save', async (route) => {
    if (lostSaves >= 2) return route.fallback();
    lostSaves += 1;
    await route.fetch();
    await route.abort('connectionreset');
  });
  await button(dialog(page), words.save).click();
  await expect(dialog(page).getByText(words.errors.save_unconfirmed)).toBeVisible();
  await shoot(page, 'ru-375-100-22-save-unconfirmed');
  await button(dialog(page), words.save).click();
  await expect(dialog(page).getByText(words.saved.replace('{name}', 'Мёд горный'))).toBeVisible();
  expect(await db.product.count({ where: { createdById: shopper.id } })).toBe(1);
});

test('a press lost on its way stays until the person goes on from it', async ({
  page,
  google,
  shopper,
}) => {
  await page.goto(shopper.address);
  await openPictures(page);
  const before = google.asked;
  const ids: string[] = [];
  await page.route('**/api/personal-emoji', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    ids.push(/name="id"\r\n\r\n([^\r]+)/.exec(route.request().postData()!)![1]);
    // The server never gets the first one.
    return ids.length === 1 ? route.abort('connectionreset') : route.fallback();
  });
  await createByName(page, 'Мёд луговой');
  // Every question is answered "no record" until the patience ends.
  const check = button(dialog(page), words.check);
  await expect(check).toBeVisible({ timeout: 30_000 });
  await expect(nameField(page)).toHaveAttribute('readonly', '');
  await expect(button(dialog(page), words.byPhoto)).toBeDisabled();
  await check.focus();
  await page.keyboard.press('Tab');
  await expect(button(dialog(page), words.changeOrRetry)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page).getByText(words.lastUnknown)).toBeVisible();
  await expect(nameField(page)).not.toHaveAttribute('readonly', '');
  expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
    true
  );
  expect(ids).toHaveLength(1);
  await button(dialog(page), words.create).click();
  await drawnResult(page);
  expect(ids).toEqual([ids[0], ids[0]]);
  expect(google.asked - before).toBe(1);
});

test('a sign-out in another tab leaves nothing for the next account', async ({
  page,
  db,
  google,
  shop,
  shopper,
}) => {
  await page.goto(shopper.address);
  await openPictures(page);
  await button(dialog(page), words.byPhoto).click();
  await page.getByTestId('personal-photo-file').setInputFiles({
    name: 'a.jpg',
    mimeType: 'image/jpeg',
    buffer: await sharp(pictureFile('honey')).flatten({ background: '#fff' }).jpeg().toBuffer(),
  });
  const release = held(google);
  await button(dialog(page), words.create).click();
  await expect(dialog(page).getByText(words.drawingClose)).toBeVisible();

  const other = await page.context().newPage();
  await other.goto('/categories');
  await other.getByRole('button', { name: ru.nav.logout }).click();
  await expect(dialog(page)).toHaveCount(0);
  release();

  const next = await signedIn(db, shop, page.context());
  await page.goto(next.address);
  await openWindow(page);
  await expect(button(dialog(page), words.entry)).toBeVisible();
  await expect(dialog(page).getByRole('button', { name: words.entryDraft })).toHaveCount(0);
  await button(dialog(page), words.entry).click();
  await button(dialog(page), words.byPhoto).click();
  await expect(dialog(page).getByRole('img', { name: words.photoAlt })).toHaveCount(0);
  await other.close();
});

const LONG_NAME =
  'Домашнее сверхдлинноеназваниевареньяизайвысимбирёмикорицей по рецепту бабушки из деревни у речки, большая банка на зиму.';

for (const [locale, width] of (['ru', 'en', 'es'] as const).flatMap((locale) =>
  [320, 375, 430].map((width) => [locale, width] as const)
)) {
  test(`every state fits: ${locale} at ${width} px, text 100 % and 200 %`, async ({
    page,
    context,
    google,
    shopper,
  }) => {
    const t = ALL[locale];
    const w = t.catalog.personalPicture;
    await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: ON }]);
    await page.setViewportSize({ width, height: 812 });
    await page.goto(shopper.address);
    expect(LONG_NAME.length).toBe(120);
    // Main screens for EN and ES and for 320 and 430; every state for RU at 375.
    const all = locale === 'ru' && width === 375;
    const main = all || width === 375 || locale === 'ru';
    const check = async (
      state: string,
      control: Locator,
      photographed = main,
      /** What must be on the screenshot, when the window has to be scrolled to it. */
      shown?: Locator
    ) => {
      for (const percent of [100, 200]) {
        await textSize(page, percent);
        const label = `${locale}-${width}-${percent}-${state}`;
        // Before the checks, so that a failed one leaves the picture of what was wrong.
        await shown?.scrollIntoViewIfNeeded();
        if (photographed) await shoot(page, label);
        await expectFits(page, label);
        await expectReachable(page, control, label);
        // A phone with its keyboard open.
        await page.setViewportSize({ width, height: 440 });
        await expectReachable(page, control, `${label}, keyboard`);
        await page.setViewportSize({ width, height: 812 });
      }
      await textSize(page, 100);
    };
    const create = button(dialog(page), w.create);
    const save = button(dialog(page), w.save);

    await openWindow(page, t);
    await check('40-entry', button(dialog(page), w.entry));
    await button(dialog(page), w.entry).click();
    await nameField(page, t).fill(LONG_NAME);
    await check('41-form-name', create);
    await button(dialog(page), w.byPhoto).click();
    await page.getByTestId('personal-photo-file').setInputFiles({
      name: 'a.jpg',
      mimeType: 'image/jpeg',
      buffer: await sharp(pictureFile('honey')).flatten({ background: '#fff' }).jpeg().toBuffer(),
    });
    await expect(dialog(page).getByRole('img', { name: w.photoAlt })).toBeVisible();
    await check('42-form-photo', create);
    await button(dialog(page), w.byName).click();

    // A press that never reaches the server: the way on from it, and the warning after it.
    await page.route('**/api/personal-emoji', (route) =>
      route.request().method() === 'POST' ? route.abort('connectionreset') : route.fallback()
    );
    await create.click();
    const change = button(dialog(page), w.changeOrRetry);
    await expect(change).toBeVisible({ timeout: 30_000 });
    await check('48-unconfirmed', change, width < 400);
    await page.unroute('**/api/personal-emoji');
    await change.click();
    await expect(dialog(page).getByText(w.lastUnknown)).toBeVisible();
    const doubt = dialog(page).getByText(w.lastUnknown);
    await check('49-after-unknown', create, width < 400, doubt);

    // An exact card stops the press before any payment.
    const before = google.asked;
    await nameField(page, t).fill(
      locale === 'ru' ? 'Яблоко' : locale === 'es' ? 'Manzana' : 'Apple'
    );
    await create.click();
    await expect(dialog(page).getByRole('alert')).toContainText(t.api.personalEmoji.exactCard);
    await check('43-exact-card', create);
    expect(google.asked).toBe(before);

    await nameField(page, t).fill(LONG_NAME);
    const release = held(google);
    await create.click();
    await expect(dialog(page).getByText(w.drawingClose)).toBeVisible();
    await check('44-drawing', button(dialog(page), w.back), all);
    release();
    await expect(save).toBeEnabled(DRAWN);
    await loaded(picture(page));
    await check('45-result', save);

    // A refusal keeps the draft and says that it was counted.
    google.answer = 'blocked';
    await button(dialog(page), w.another).click();
    await expect(dialog(page).getByRole('alert')).toHaveText(
      `${t.api.personalEmoji.refusedByRules} ${t.api.personalEmoji.counted}`
    );
    await check('46-refused', save);
    google.answer = 'empty';
    await button(dialog(page), w.another).click();
    await expect(dialog(page).getByRole('alert')).toHaveText(
      `${t.api.personalEmoji.noPicture} ${t.api.personalEmoji.counted}`
    );
    // The third attempt was the last one of this person.
    await expect(button(dialog(page), w.another)).toBeDisabled();
    await expect(resultName(page, t)).toHaveValue(LONG_NAME);
    await check('47-used-up', save);
  });
}

test('states that need an answer the server rarely gives', async ({ page, google, shopper }) => {
  test.setTimeout(240_000);
  await page.goto(shopper.address);
  await openPictures(page);
  const refuse = (status: number, code: string, more: object = {}) =>
    page.route(
      '**/api/personal-emoji',
      (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status, json: { code, error: code, ...more } })
          : route.fallback(),
      { times: 1 }
    );
  const state = async (name: string, text: string) => {
    await expect(dialog(page)).toContainText(text);
    for (const percent of [100, 200]) {
      await textSize(page, percent);
      await expectFits(page, name);
      await dialog(page).getByText(text).first().scrollIntoViewIfNeeded();
      await shoot(page, `ru-375-${percent}-${name}`);
    }
    await textSize(page, 100);
  };
  await nameField(page).fill('Мёд');
  await refuse(503, 'ai_busy');
  await button(dialog(page), words.create).click();
  await state('14-busy', ru.api.aiQuota.busy);
  await refuse(503, 'personal_google_unavailable', { counted: true });
  await button(dialog(page), words.create).click();
  await state('15-google-unavailable', ru.api.personalEmoji.googleUnavailable);
  await refuse(429, 'ai_day_used_up');
  await button(dialog(page), words.create).click();
  await state('16-day-used-up', ru.api.aiQuota.exhausted);
  await refuse(503, 'ai_month_used_up');
  await button(dialog(page), words.create).click();
  await state('17-month-used-up', ru.api.aiQuota.monthlyUsedUp.split('{')[0]);
  await page.getByTestId('personal-photo-file').count();
  await button(dialog(page), words.byPhoto).click();
  await page.getByTestId('personal-photo-file').setInputFiles({
    name: 'a.heic',
    mimeType: 'image/heic',
    buffer: Buffer.from('....ftypheic....'),
  });
  await state('18-heic', ru.account.avatar.photoIssue.PHOTO_TYPE);
  await button(dialog(page), words.byName).click();

  await page.route('**/api/personal-emoji', (route) =>
    route.request().method() === 'POST' ? route.abort('connectionreset') : route.fallback()
  );
  await page.route('**/api/personal-emoji/outcome', (route) => route.abort('connectionreset'));
  await button(dialog(page), words.create).click();
  await state('19-checking', words.checking);
  await expect(button(dialog(page), words.check)).toBeVisible({ timeout: 30_000 });
  await state('20-unknown', words.unknownOutcome);
  await page.unroute('**/api/personal-emoji/outcome');
  await button(dialog(page), words.changeOrRetry).click();
  await state('21-outcome-unknown-form', words.lastUnknown);
  await page.unroute('**/api/personal-emoji');

  await button(dialog(page), words.create).click();
  await drawnResult(page);
  await resultName(page).fill('Яблоко зелёное');
  await button(dialog(page), words.save).click();
  await state('23-similar-cards', ru.api.products.choiceRequired);
  await resultName(page).fill('Яблоко');
  await button(dialog(page), words.save).click();
  await state('24-exact-on-save', ru.api.personalEmoji.exactCard);

  await page.route('**/api/personal-emoji/save', (route) =>
    route.fulfill({ status: 409, json: { code: 'personal_draft_expired', error: 'x' } })
  );
  await page.route(
    '**/api/personal-emoji',
    (route) =>
      route.fulfill({ json: { enabled: true, draft: null, attempts: null, usedUp: null } }),
    { times: 1 }
  );
  await button(dialog(page), words.save).click();
  await state('25-draft-expired', ru.api.personalEmoji.draftExpired);
  await page.unroute('**/api/personal-emoji/save');
  await page.route('**/api/personal-emoji', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 401, json: { error: 'x' } })
      : route.fallback()
  );
  await nameField(page).fill('Мёд');
  await button(dialog(page), words.create).click();
  // The draft that the server still has comes back after the refusal and changes the view.
  await expect(button(dialog(page), words.save)).toBeVisible();
  await state('26-signed-out', words.errors.signed_out);
  expect(google.asked).toBeGreaterThan(0);
});

test('the keyboard reaches every control and the focus goes back', async ({ page, shopper }) => {
  await page.goto(shopper.address);
  const add = button(page, new RegExp(`${ru.catalog.products.addOwn}$`));
  await add.focus();
  await page.keyboard.press('Enter');
  const entry = button(dialog(page), words.entry);
  await entry.focus();
  await page.keyboard.press('Enter');
  const inside = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
  await expect.poll(inside).toBe(true);
  for (let step = 0; step < 8; step += 1) {
    await page.keyboard.press('Tab');
    expect(await inside()).toBe(true);
  }
  const tabTo = async (control: Locator) => {
    for (let step = 0; step < 12; step += 1) {
      await page.keyboard.press('Tab');
      if (await control.evaluate((element) => element === document.activeElement)) break;
    }
    await expect(control).toBeFocused();
  };
  // The form of a photo, down to the link under its note.
  await button(dialog(page), words.byPhoto).focus();
  await page.keyboard.press('Enter');
  await tabTo(button(dialog(page), words.choosePhoto));
  await tabTo(dialog(page).getByRole('link', { name: words.photoTerms }));
  await button(dialog(page), words.byName).focus();
  await page.keyboard.press('Enter');

  await nameField(page).focus();
  await page.keyboard.type('Мёд клеверный');
  await page.keyboard.press('Enter');
  await drawnResult(page);
  await expect.poll(inside).toBe(true);
  await resultName(page).focus();
  // On to the button itself, then back to save from the name.
  await tabTo(button(dialog(page), words.save));
  await resultName(page).focus();
  await page.keyboard.press('Enter');
  await expect(
    dialog(page).getByText(words.saved.replace('{name}', 'Мёд клеверный'))
  ).toBeVisible();
  await expect.poll(inside).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(add).toBeFocused();

  // Back from the pictures, the focus is on the way into them.
  await page.keyboard.press('Enter');
  await button(dialog(page), words.entry).click();
  await button(dialog(page), words.back).click();
  await expect(button(dialog(page), words.entry)).toBeFocused();
});

// AGE-2090, AC-28: a new picture for an own product, from «Account → My products».

/** An own product whose picture, when it has one, is an ordinary one of an invented food. */
const ownProduct = async (
  db: PrismaClient,
  shop: Shop,
  person: Person,
  name: string,
  old?: ProductPicture
) =>
  db.product.create({
    data: {
      name,
      nameEn: name,
      emoji: '',
      categoryId: shop.categoryId,
      createdById: person.id,
      isGlobal: false,
      isCustom: !!old,
      imageUrl: old ? await dataUrl(old) : null,
    },
  });

/** The form of one own product. The page is loaded when it is another one. */
async function openOwn(page: Page, name: string, t = ru) {
  await page.goto('/account');
  await button(page, new RegExp(`^${t.account.products.title}`)).click();
  await button(dialog(page), new RegExp(`^${name}`)).click();
  await expect(dialog(page).getByLabel(t.account.products.nameLabel)).toBeVisible();
}

const storedImage = async (db: PrismaClient, id: string) =>
  (await db.product.findUniqueOrThrow({ where: { id }, select: { imageUrl: true } })).imageUrl;
const PRODUCT_URL = '**/api/account/products/*';
const isPut = (route: { request: () => { method: () => string } }) =>
  route.request().method() === 'PATCH';

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`own product: every state of a new picture, ${locale} at 375 px`, async ({
    page,
    context,
    db,
    shop,
    google,
    shopper,
  }) => {
    test.setTimeout(300_000);
    const t = ALL[locale];
    const own = t.account.products;
    const w = t.catalog.personalPicture;
    await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: ON }]);
    const honey = await ownProduct(db, shop, shopper, 'Kvass', 'bread');
    const bare = await ownProduct(db, shop, shopper, 'Ayran');
    const doomed = await ownProduct(db, shop, shopper, 'Kefir', 'milk');
    const old = honey.imageUrl!;

    const state = async (name: string, control: Locator, text?: string) => {
      if (text) await expect(dialog(page)).toContainText(text);
      if (text) await dialog(page).getByText(text).first().scrollIntoViewIfNeeded();
      await shoot(page, `own-${locale}-${name}`);
      await expectFits(page, `${locale}-${name}`);
      await expectReachable(page, control, `${locale}-${name}`);
    };
    const replace = button(dialog(page), own.replacePicture);
    const put = button(dialog(page), w.put);
    const back = button(dialog(page), w.back);
    const create = button(dialog(page), w.create);
    const cancel = button(dialog(page), t.common.cancel);
    /** The next put is answered by the test and never reaches the server. */
    const answer = (status: number, json: object, headers?: Record<string, string>) =>
      page.route(
        PRODUCT_URL,
        (route) => (isPut(route) ? route.fulfill({ status, json, headers }) : route.fallback()),
        { times: 1 }
      );
    const confirm = async () => {
      await put.click();
      await expect(dialog(page).getByText(own.replaceText)).toBeVisible();
      await replace.click();
    };

    await openOwn(page, 'Kvass', t);
    await expect(replace).toBeVisible();
    await state('01-form', replace);

    // It was offered before and cannot be asked now.
    await page.route('**/api/personal-emoji', (route) =>
      route.fulfill({ status: 500, json: { error: 'x' } })
    );
    await cancel.click();
    await button(dialog(page), /^Kvass/).click();
    await state('02-load-failed', button(dialog(page), w.retry), w.loadFailed);
    await page.unroute('**/api/personal-emoji');
    await button(dialog(page), w.retry).click();

    await replace.click();
    await expect(nameField(page, t)).toHaveValue('Kvass');
    await state('03-screen', create);
    // No empty band under the title of the window.
    const cross = (await button(dialog(page), t.common.close).boundingBox())!;
    const modes = (await dialog(page).getByRole('group', { name: w.modeLabel }).boundingBox())!;
    expect(modes.y - (cross.y + cross.height)).toBeLessThanOrEqual(24);

    // A press that never reaches the server.
    await page.route('**/api/personal-emoji', (route) =>
      route.request().method() === 'POST' ? route.abort('connectionreset') : route.fallback()
    );
    await create.click();
    const change = button(dialog(page), w.changeOrRetry);
    await expect(change).toBeVisible({ timeout: 30_000 });
    await state('04-press-lost', change, w.unknownOutcome);
    await page.unroute('**/api/personal-emoji');
    await change.click();

    // At another product a press would be another one: no free repeat is promised there.
    await back.click();
    await cancel.click();
    await button(dialog(page), /^Ayran/).click();
    await button(dialog(page), own.createPicture).click();
    await expect(nameField(page, t)).toHaveValue('Ayran');
    await expect(dialog(page).getByText(w.lastUnknown)).toHaveCount(0);
    await state('04b-unknown-elsewhere', create, w.lastUnknownElsewhere);
    await back.click();
    await cancel.click();
    await button(dialog(page), /^Kvass/).click();
    await replace.click();
    await expect(dialog(page).getByText(w.lastUnknown)).toBeVisible();
    await expect(nameField(page, t)).toHaveValue('Kvass');

    // A refusal of a press. No call is made, so no attempt is spent on the picture of this state.
    await page.route(
      '**/api/personal-emoji',
      (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({
              status: 503,
              json: { code: 'personal_google_unavailable', error: 'x' },
            })
          : route.fallback(),
      { times: 1 }
    );
    await create.click();
    await state('05-press-refused', create, t.api.personalEmoji.googleUnavailable);

    // Closed during the drawing: the wait is where it was left.
    const release = held(google);
    await create.click();
    await expect(dialog(page).getByText(w.drawingClose)).toBeVisible();
    await state('06-drawing', back, w.drawingClose);
    // The cross is one step back here, to the form.
    await button(dialog(page), t.common.close).click();
    await replace.click();
    await expect(dialog(page).getByText(w.drawingClose)).toBeVisible();
    release();
    await expect(put).toBeEnabled(DRAWN);
    await loaded(picture(page));
    await state('07-result', put);

    // Cancelled: the old picture stays and the new one waits.
    await put.click();
    await expect(dialog(page).getByText(own.replaceText)).toBeVisible();
    await state('08-confirm', replace);
    await cancel.click();
    await expect(put).toBeFocused();
    expect(await storedImage(db, honey.id)).toBe(old);

    // The product gets a new version while the question is open, and the list is read again.
    await put.click();
    await expect(dialog(page).getByText(own.replaceText)).toBeVisible();
    await db.product.update({ where: { id: honey.id }, data: { updatedAt: new Date() } });
    await context.setOffline(true);
    await context.setOffline(false);
    await state('08b-pair-changed', put, own.pairChanged);
    expect(await storedImage(db, honey.id)).toBe(old);

    // Another window makes a newer picture between the showing and the confirmation.
    await put.click();
    const other = await context.newPage();
    await openOwn(other, 'Kvass', t);
    await button(dialog(other), own.replacePicture).click();
    const first = await picture(other).getAttribute('src');
    google.picture = 'zucchini';
    await button(dialog(other), w.another).click();
    await expect(picture(other)).not.toHaveAttribute('src', first!, DRAWN);
    await expect(button(dialog(other), w.put)).toBeEnabled(DRAWN);
    await replace.click();
    await state('09-picture-not-available', put, t.api.ownProducts.pictureReplaced);
    expect(await storedImage(db, honey.id)).toBe(old);

    // Another tab renames the product.
    await button(dialog(other), w.back).click();
    await dialog(other).getByLabel(own.nameLabel).fill('Kvass 2');
    await button(dialog(other), own.save).click();
    await expect(dialog(other).getByText(own.saved)).toBeVisible();
    await other.close();
    await confirm();
    await state('10-conflict', put, own.pictureConflict);
    expect(await storedImage(db, honey.id)).toBe(old);

    await answer(503, { code: 'PRODUCT_BUSY', error: t.api.ownProducts.busy });
    await confirm();
    await state('11-busy', button(dialog(page), own.again), t.api.ownProducts.busy);
    await answer(429, { error: t.api.rateLimited }, { 'Retry-After': '1800' });
    await confirm();
    await state('12-limit', put, t.api.rateLimited);
    await answer(401, { error: 'x' });
    await confirm();
    await state('13-signed-out', button(dialog(page), own.signIn), own.signedOut);

    // Neither the put nor the reading of the list gets through.
    await page.route(PRODUCT_URL, (route) =>
      isPut(route) ? route.abort('connectionreset') : route.fallback()
    );
    await page.route('**/api/account/products', (route) => route.abort('connectionreset'));
    await confirm();
    await state('14-unknown', button(dialog(page), own.checkAgain), own.unknownPicture);
    await page.unroute('**/api/account/products');
    await page.unroute(PRODUCT_URL);
    await button(dialog(page), own.checkAgain).click();
    await state('15-not-put', put, own.notPut);

    // Held on its way: nothing else can be done and a second tap sends nothing.
    let puts = 0;
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    await page.route(PRODUCT_URL, async (route) => {
      if (!isPut(route)) return route.fallback();
      puts += 1;
      await gate;
      return route.fallback();
    });
    await put.click();
    await replace.dblclick();
    const busy = button(dialog(page), w.putting);
    await state('16-putting', busy);
    await busy.click({ force: true });
    await expect(cancel).toBeDisabled();
    await expect(button(dialog(page), t.common.close)).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog(page).getByText(own.replaceText)).toBeVisible();
    go();
    await state('17-put', replace, own.pictureSet);
    expect(puts).toBe(1);
    await page.unroute(PRODUCT_URL);
    const now = await storedImage(db, honey.id);
    expect(now).toContain('/api/personal-emoji/');
    await loaded(picture(page));

    // The first picture of a product, with the last attempt of the month: nothing to confirm.
    await openOwn(page, 'Ayran', t);
    const first_ = button(dialog(page), own.createPicture);
    await state('18-no-picture', first_);
    await first_.click();
    await create.click();
    await expect(put).toBeEnabled(DRAWN);
    await loaded(picture(page));
    await state('19-used-up-ready', put);
    await expect(button(dialog(page), w.another)).toBeDisabled();
    await put.click();
    await expect(dialog(page).getByText(own.pictureSet)).toBeVisible();
    expect(await storedImage(db, bare.id)).toContain('/api/personal-emoji/');
    await button(dialog(page), own.replacePicture).click();
    await state('20-used-up-form', back);
    await expect(create).toBeDisabled();

    // The product is deleted while its screen is open.
    await openOwn(page, 'Kefir', t);
    await button(dialog(page), own.replacePicture).click();
    await db.product.delete({ where: { id: doomed.id } });
    await db.user.update({ where: { id: shopper.id }, data: { role: 'ADMIN' } });
    await page.route('**/api/personal-emoji', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 404,
            json: { code: 'personal_product_gone', error: t.api.personalEmoji.productGone },
          })
        : route.fulfill({
            json: {
              enabled: true,
              draft: null,
              attempts: { limit: 3, left: 1 },
              usedUp: null,
            },
          })
    );
    await button(dialog(page), w.back).click();
    await button(dialog(page), own.replacePicture).click();
    await create.click();
    await expect(dialog(page)).toContainText(own.gone);
    await shoot(page, `own-${locale}-21-gone`);
    await expectFits(page, `${locale}-gone`);
  });
}

test('own product: a lost answer, a reload while it is sent and a new sign-in', async ({
  page,
  db,
  shop,
  google,
  shopper,
}) => {
  const own = ru.account.products;
  const product = await ownProduct(db, shop, shopper, 'Тархун', 'bread');
  const replace = button(dialog(page), own.replacePicture);
  const put = button(dialog(page), words.put);
  const draw = async () => {
    await replace.click();
    if (!(await put.isVisible())) await button(dialog(page), words.create).click();
    await expect(put).toBeEnabled(DRAWN);
  };
  const before = google.asked;

  // The answer is lost after the server has done all of its work.
  await openOwn(page, 'Тархун');
  await draw();
  await page.route(
    PRODUCT_URL,
    async (route) => {
      if (!isPut(route)) return route.fallback();
      await route.fetch();
      await route.abort('connectionreset');
    },
    { times: 1 }
  );
  await put.click();
  await replace.click();
  await expect(dialog(page).getByText(own.pictureSet)).toBeVisible();
  const first = await storedImage(db, product.id);
  expect(first).toContain('/api/personal-emoji/');

  // The page is loaded again while the put is on its way: what was written is read and shown.
  google.picture = 'zucchini';
  await draw();
  let written = () => {};
  const done = new Promise<void>((resolve) => (written = resolve));
  await page.route(
    PRODUCT_URL,
    async (route) => {
      if (!isPut(route)) return route.fallback();
      // The server does its work; the page never hears of it.
      await route.fetch();
      written();
    },
    { times: 1 }
  );
  await put.click();
  await replace.click();
  await done;
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await openOwn(page, 'Тархун');
  const second = await storedImage(db, product.id);
  expect(second).not.toBe(first);
  await expect(dialog(page).locator(`img[src*="${second}"]`)).toBeVisible();
  await replace.click();
  await expect(button(dialog(page), words.create)).toBeVisible();
  await expect(put).toHaveCount(0);
  await button(dialog(page), words.back).click();

  // The sign-in ends; after the next one the ready picture is still there and can be put.
  google.picture = 'honey';
  await draw();
  await page.context().clearCookies({ name: /session-token/ });
  await put.click();
  await replace.click();
  await expect(dialog(page).getByText(own.signedOut)).toBeVisible();
  await button(dialog(page), own.signIn).click();
  await expect(page).toHaveURL(/\/login/);
  await signIn(page.context(), shopper.email);
  await openOwn(page, 'Тархун');
  await replace.click();
  await put.click();
  await replace.click();
  await expect(dialog(page).getByText(own.pictureSet)).toBeVisible();
  expect(await storedImage(db, product.id)).not.toBe(second);
  expect(google.asked - before).toBe(3);
});

test('own product: a photo and the keyboard alone', async ({ page, db, shop, shopper }) => {
  const own = ru.account.products;
  const product = await ownProduct(db, shop, shopper, 'Морс');
  const press = async (control: Locator) => {
    // Reached by Tab, from wherever the focus is inside the window.
    for (let step = 0; step < 30; step += 1) {
      if (await control.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(control).toBeFocused();
    await page.keyboard.press('Enter');
  };
  await openOwn(page, 'Морс');
  await press(button(dialog(page), own.createPicture));
  await press(button(dialog(page), words.byPhoto));
  await page.getByTestId('personal-photo-file').setInputFiles({
    name: 'a.jpg',
    mimeType: 'image/jpeg',
    buffer: await sharp(pictureFile('honey')).flatten({ background: '#fff' }).jpeg().toBuffer(),
  });
  await expect(dialog(page).getByRole('img', { name: words.photoAlt })).toBeVisible();
  await press(button(dialog(page), words.create));
  await expect(button(dialog(page), words.put)).toBeEnabled(DRAWN);
  await press(button(dialog(page), words.put));
  await expect(dialog(page).getByText(own.pictureSet)).toBeVisible();
  expect(await storedImage(db, product.id)).toContain('/api/personal-emoji/');

  // Escape goes back one step at a time, to the button that opened it.
  await press(button(dialog(page), own.replacePicture));
  await page.keyboard.press('Escape');
  await expect(button(dialog(page), own.replacePicture)).toBeFocused();
});
