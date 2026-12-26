import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '../../src/test/playwright-prisma';
import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { LOCALE_COOKIE, type Locale } from '../../src/i18n/config';
import type { Messages } from '../../src/i18n/messages';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import {
  createPerson,
  disposableDatabaseUrl,
  ensureCatalogue,
  FAMILY_PASSWORD as PASSWORD,
} from './fixtures/family-db';
import {
  GUEST_DB_ENV,
  GUEST_PROVIDER_ORIGIN,
  LETTER_ORIGIN,
  PLAIN_ORIGIN,
} from './fixtures/guest-servers';

// AGE-2113, AC-3 and AC-5 to AC-8: a guest with one list, and the way to an account. Started by
// playwright.guest.config.ts only. GUEST_E2E_SHOTS names a folder for the pictures of the walk, and
// GUEST_E2E_VIDEO one for its recordings.
base.skip(!process.env[GUEST_DB_ENV], 'Needs the database of playwright.guest.config.ts');

const PARTS = ['auth', 'catalog', 'common', 'guest', 'history', 'home', 'lists', 'nav'] as const;
const messagesOf = (locale: Locale) =>
  Object.fromEntries(
    PARTS.map((part) => [
      part,
      JSON.parse(
        readFileSync(path.join(process.cwd(), `src/i18n/messages/${locale}/${part}.json`), 'utf8')
      ),
    ])
  ) as Pick<Messages, (typeof PARTS)[number]>;
const ru = messagesOf('ru');

const PHONE = { width: 375, height: 812 };
const shots = process.env.GUEST_E2E_SHOTS;
const videos = process.env.GUEST_E2E_VIDEO;

const test = base.extend<object, { db: PrismaClient }>({
  db: [
    async ({}, use) => {
      const db = new PrismaClient({
        adapter: createPrismaPgAdapter(
          disposableDatabaseUrl(GUEST_DB_ENV, process.env[GUEST_DB_ENV])
        ),
      });
      // One worker fills the catalogue, the others wait for it.
      await db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(2113)`;
          await ensureCatalogue(db);
        },
        { timeout: 20_000 }
      );
      await use(db);
      await db.$disconnect();
    },
    { scope: 'worker' },
  ],
});

// Every browser has an address of its own, as people do: the limits of the sign-in count by it.
// 198.18.0.0/15 is reserved for tests.
let lastAddress = 0;

type Options = { origin?: string; locale?: Locale; video?: string };
async function openBrowser(
  browser: Browser,
  { origin = PLAIN_ORIGIN, locale = 'ru', video }: Options = {}
) {
  const address = `198.18.${base.info().workerIndex % 250}.${++lastAddress}`;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: PHONE,
    screen: PHONE,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale,
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'x-forwarded-for': address },
    ...(videos && video && { recordVideo: { dir: path.join(videos, video), size: PHONE } }),
  });
  await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: origin }]);
  await context.route('**/*', (route) => {
    const target = new URL(route.request().url()).origin;
    return target === origin || target === GUEST_PROVIDER_ORIGIN ? route.continue() : route.abort();
  });
  return context;
}

/** Whoever signs in with Google in this browser is this person. */
const useGoogleAs = (context: BrowserContext, email: string) =>
  context.route(`${GUEST_PROVIDER_ORIGIN}/authorize**`, (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('fixture_email', email);
    return route.fulfill({ status: 302, headers: { location: url.href } });
  });

type Guest = { userId: string; listId: string; itemId: string };

/** A guest of this browser with a noted product in the list and a completed purchase. */
async function startGuest(db: PrismaClient, context: BrowserContext): Promise<Guest> {
  const answer = await context.request.post('/api/auth/guest');
  expect(answer.status()).toBe(201);
  const session = await (await context.request.get('/api/auth/session')).json();
  const userId: string = session.user.id;
  expect(session.user.isGuest).toBe(true);
  const [list, ...others] = await db.list.findMany({ where: { userId } });
  expect(others).toEqual([]);
  const [cheese, milk] = await db.product.findMany({
    where: { nameEn: { in: ['Milk', 'Cheese'] }, isGlobal: true },
    orderBy: { nameEn: 'asc' },
  });
  await db.item.create({ data: { listId: list.id, productId: milk.id, isPurchased: true } });
  const done = await context.request.post('/api/history', { data: { listId: list.id } });
  expect(done.ok()).toBe(true);
  const item = await db.item.create({
    data: { listId: list.id, productId: cheese.id, note: '300 г' },
  });
  return { userId, listId: list.id, itemId: item.id };
}

/** Everything the promotion must leave as it is. */
const dataOf = (db: PrismaClient, userId: string) =>
  Promise.all([
    db.list.findMany({
      where: { userId },
      orderBy: { id: 'asc' },
      include: { items: { orderBy: { id: 'asc' } } },
    }),
    db.listHistory.findMany({
      where: { userId },
      orderBy: { id: 'asc' },
      include: { items: { orderBy: { id: 'asc' } } },
    }),
    db.favorite.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
  ]);

const sessionOf = async (context: BrowserContext) =>
  (await (await context.request.get('/api/auth/session')).json()).user as
    { id: string; isGuest?: boolean } | undefined;

const dairyPath = async (db: PrismaClient, listId: string) => {
  const dairy = await db.category.findFirstOrThrow({ where: { nameEn: 'Dairy' } });
  return `/categories/${dairy.id}/products?listId=${listId}`;
};
const register = (address: string) => `/register?callbackUrl=${encodeURIComponent(address)}`;
const offerOf = (page: Page, t = ru) => page.getByRole('dialog', { name: t.guest.offer.title });
const createAccount = (page: Page, t = ru) =>
  page.getByRole('link', { name: t.guest.offer.create, exact: true });
const newEmail = () => `guest-${randomUUID()}@example.test`;

async function submitRegistration(page: Page, email: string, t = ru) {
  // The form opens when the session is known: the page is mounted again at that moment.
  await expect(page.getByText(t.auth.register.guestNotice)).toBeVisible();
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#confirmPassword').fill(PASSWORD);
  await page.getByRole('button', { name: t.auth.register.saveAccount, exact: true }).click();
}

async function signIn(page: Page, email: string, t = ru) {
  await expect(page.getByRole('button', { name: t.auth.login.submit, exact: true })).toBeEnabled();
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: t.auth.login.submit, exact: true }).click();
}

const lettersTo = async (email: string): Promise<string[]> =>
  (await fetch(`${GUEST_PROVIDER_ORIGIN}/letters?to=${encodeURIComponent(email)}`)).json();
const linkOf = (letter: string) => letter.match(/http:\/\/localhost:3208\/api\S+/)![0];

/** Remembers the requests that a guest and a visitor must not cause. */
function watchClosed(page: Page) {
  const closed: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    const call = `${request.method()} ${pathname}`;
    if (/^\w+ \/api\/favorites$|^GET \/api\/history$|^POST \/api\/lists$/.test(call)) {
      closed.push(call);
    }
  });
  return closed;
}

async function expectNoOverflow(page: Page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width, `the width of ${page.url()}`).toBeLessThanOrEqual(PHONE.width);
}

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`the whole path of a guest at 375 px (${locale})`, async ({ browser, db }) => {
    const t = messagesOf(locale);
    const context = await openBrowser(browser, { locale, video: locale });
    const page = await context.newPage();
    const closed = watchClosed(page);
    let step = 0;
    const shoot = async (name: string) => {
      await page.waitForLoadState('networkidle');
      await expectNoOverflow(page);
      step += 1;
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: path.join(shots, `375-${locale}-${String(step).padStart(2, '0')}-${name}.png`),
        animations: 'disabled',
      });
    };
    const nav = (name: string) => page.locator('nav').getByRole('link', { name, exact: true });

    await page.goto('/');
    await page.getByRole('main').getByRole('button', { name: t.home.actions.start }).click();
    await expect(page).toHaveURL(/\/categories$/);
    await expect(nav(t.guest.nav.myList)).toBeVisible();
    await shoot('catalogue');
    const { id: userId } = (await sessionOf(context))!;

    // An own product comes with an account; the search says so.
    await page.getByPlaceholder(t.catalog.search.placeholder).fill('qwertyuiop');
    await expect(page.getByText(t.guest.search.ownProducts)).toBeVisible();
    await shoot('search-nothing-found');
    await page.getByRole('button', { name: t.guest.search.createAccount }).click();
    await expect(offerOf(page, t)).toBeVisible();
    await shoot('search-offer');
    await page.keyboard.press('Escape');
    await page.getByPlaceholder(t.catalog.search.placeholder).fill('');

    // Two purchases in a row in the same list.
    const listUrls: string[] = [];
    for (const round of [1, 2]) {
      await nav(t.nav.catalog).click();
      await page.locator('a[href*="/products"]').nth(round).click();
      const cards = page.getByTestId('product-card');
      await cards.first().click();
      await cards.nth(1).click();
      if (round === 1) await shoot('products-marked');
      await page.getByRole('button', { name: t.catalog.selectionBar.add, exact: true }).click();
      await expect(page).toHaveURL(/\/lists\/[^/]+$/);
      listUrls.push(page.url());
      const rows = page.getByTestId('shopping-item');
      await expect(rows).toHaveCount(2);
      if (round === 1) await shoot('list');
      for (const bought of [1, 2]) {
        await rows.locator('[aria-pressed="false"]').first().click();
        await expect(rows.locator('[aria-pressed="true"]')).toHaveCount(bought);
      }
      if (round === 1) await shoot('list-bought');
      await page.getByRole('button', { name: t.lists.listPage.completePurchase }).click();
      await expect(page.getByRole('heading', { name: t.guest.finished.title })).toBeFocused();
      expect(page.url()).toBe(listUrls[0]);
      if (round === 1) await shoot('finished');
    }
    const histories = await db.listHistory.findMany({ where: { userId } });
    expect(histories).toHaveLength(2);
    expect(new Set(histories.map(({ listId }) => listId)).size).toBe(1);

    await nav(t.guest.nav.myList).click();
    await page.getByRole('button', { name: t.lists.listsPage.newList }).click();
    await expect(offerOf(page, t)).toBeVisible();
    await shoot('new-list-offer');
    await page.keyboard.press('Escape');
    await shoot('lists');

    await nav(t.nav.account).click();
    await expect(createAccount(page, t)).toBeVisible();
    await shoot('account');
    for (const address of ['/history', '/categories/favorites']) {
      await page.goto(address);
      await expect(createAccount(page, t)).toHaveAttribute('href', register(address));
      await shoot(address.split('/').at(-1)!);
    }
    await page.goto('/login');
    await expect(page.getByText(t.guest.login.notice)).toBeVisible();
    await shoot('login');

    // A star opens the offer; the registration keeps everything and returns to the star.
    const [list] = await db.list.findMany({ where: { userId } });
    const address = await dairyPath(db, list.id);
    await page.goto(address);
    await page.getByTestId('product-card').first().click();
    const star = page.getByRole('button', { name: t.catalog.shared.addFavorite }).first();
    await star.click();
    await expect(offerOf(page, t)).toBeVisible();
    await shoot('star-offer');
    expect(closed).toEqual([]);
    const before = await dataOf(db, userId);
    await createAccount(page, t).click();
    await expect(page).toHaveURL(new RegExp('/register\\?callbackUrl='));
    await expect(page.getByText(t.auth.register.guestNotice)).toBeVisible();
    await shoot('register');
    await submitRegistration(page, newEmail(), t);
    await expect(page).toHaveURL(PLAIN_ORIGIN + address);
    await expect(
      page.getByText(t.catalog.selectionBar.selected.replace('{count}', '1'))
    ).toBeVisible();
    expect(await sessionOf(context)).toMatchObject({ id: userId, isGuest: false });
    expect(await dataOf(db, userId)).toEqual(before);
    // The closed action is not repeated by itself; pressed again, it works.
    expect(closed.filter((call) => !call.startsWith('GET'))).toEqual([]);
    await expect(star).toBeVisible();
    await shoot('account-same-place');
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/favorites') && response.request().method() === 'POST'
    );
    await star.click();
    expect((await saved).ok()).toBe(true);

    await page.goto('/history');
    await expect(page.getByText(list.name).first()).toBeVisible();
    await expect(createAccount(page, t)).toHaveCount(0);
    await shoot('account-history');
    await context.close();
  });
}

test('a closed page opens with its data right after the registration, without a reload', async ({
  browser,
  db,
}) => {
  const context = await openBrowser(browser);
  const guest = await startGuest(db, context);
  const before = await dataOf(db, guest.userId);
  // The second tab stays open as it is: it must follow the promotion as well.
  const other = await context.newPage();
  await other.goto('/history');
  await expect(createAccount(other)).toBeVisible();

  const page = await context.newPage();
  await page.goto('/history');
  let loads = 0;
  page.on('load', () => (loads += 1));
  await createAccount(page).click();
  await submitRegistration(page, newEmail());
  await expect(page).toHaveURL(`${PLAIN_ORIGIN}/history`);
  const [list] = before[0];
  for (const tab of [page, other]) {
    // What a phone sends when the person returns to the tab; a headless one is never hidden.
    await tab.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(tab.getByText(list.name).first()).toBeVisible();
    await expect(createAccount(tab)).toHaveCount(0);
  }
  expect(loads).toBe(0);
  expect(await dataOf(db, guest.userId)).toEqual(before);
  await context.close();
});

for (const where of ['the same tab', 'another tab', 'another browser'] as const) {
  test(`the letter opened in ${where} leads back to the place of the offer`, async ({
    browser,
    db,
  }) => {
    const context = await openBrowser(browser, { origin: LETTER_ORIGIN });
    const guest = await startGuest(db, context);
    const before = await dataOf(db, guest.userId);
    const address = await dairyPath(db, guest.listId);
    const email = newEmail();
    const page = await context.newPage();
    await page.goto(address);
    await page.getByTestId('product-card').first().click();
    await page.getByRole('button', { name: ru.catalog.shared.addFavorite }).first().click();
    await createAccount(page).click();
    await submitRegistration(page, email);
    await expect(page.getByText(ru.auth.login.registeredVerify)).toBeVisible();
    // Before the confirmation there is no session, and the page speaks to nobody's guest.
    expect(await sessionOf(context)).toBeUndefined();
    await expect(page.getByText(ru.guest.login.notice)).toHaveCount(0);

    let letters = await lettersTo(email);
    expect(letters).toHaveLength(1);
    if (where === 'another tab') {
      // Resent from the sign-in page: the second letter carries the address too.
      await signIn(page, email);
      await page.getByRole('button', { name: ru.auth.login.resendAgain }).click();
      await expect(page.getByText(ru.auth.login.resendSent)).toBeVisible();
      letters = await lettersTo(email);
      expect(letters).toHaveLength(2);
    }
    const reader =
      where === 'another browser' ? await openBrowser(browser, { origin: LETTER_ORIGIN }) : context;
    const tab = where === 'the same tab' ? page : await reader.newPage();
    await tab.goto(linkOf(letters.at(-1)!));
    await expect(tab.getByText(ru.auth.login.verified)).toBeVisible();
    expect(await sessionOf(reader)).toBeUndefined();
    await signIn(tab, email);
    await expect(tab).toHaveURL(LETTER_ORIGIN + address);
    expect(await sessionOf(reader)).toMatchObject({ id: guest.userId, isGuest: false });
    expect(await dataOf(db, guest.userId)).toEqual(before);
    // The marks live in the tab where they were made.
    const marks = tab.getByText(ru.catalog.selectionBar.selected.replace('{count}', '1'));
    await expect(tab.getByTestId('product-card').first()).toBeVisible();
    await expect(marks).toHaveCount(where === 'the same tab' ? 1 : 0);
    await context.close();
    if (reader !== context) await reader.close();
  });
}

test('Google keeps the guest and returns to the place of the offer', async ({ browser, db }) => {
  const context = await openBrowser(browser, { origin: LETTER_ORIGIN });
  const guest = await startGuest(db, context);
  const before = await dataOf(db, guest.userId);
  await useGoogleAs(context, newEmail());
  const page = await context.newPage();
  await page.goto('/history');
  await createAccount(page).click();
  await page.getByRole('button', { name: ru.auth.register.saveWithGoogle }).click();
  await expect(page).toHaveURL(`${LETTER_ORIGIN}/history`);
  await expect(page.getByText(before[0][0].name).first()).toBeVisible();
  expect(await sessionOf(context)).toMatchObject({ id: guest.userId, isGuest: false });
  expect(await dataOf(db, guest.userId)).toEqual(before);
  await context.close();
});

test('a refusal keeps the guest, the data and the address', async ({ browser, db }) => {
  const context = await openBrowser(browser);
  const guest = await startGuest(db, context);
  const before = await dataOf(db, guest.userId);
  const taken = await createPerson(db, 'Somebody');
  await useGoogleAs(context, taken.email);
  const page = await context.newPage();
  await page.goto('/categories/favorites');
  await createAccount(page).click();
  const expectKept = async () => {
    expect(new URL(page.url()).searchParams.get('callbackUrl')).toBe('/categories/favorites');
    expect(await sessionOf(context)).toMatchObject({ id: guest.userId, isGuest: true });
    expect(await dataOf(db, guest.userId)).toEqual(before);
  };

  const refused = page.waitForResponse('**/api/auth/register');
  await submitRegistration(page, taken.email);
  expect((await refused).status()).toBe(400);
  await expect(
    page.getByRole('button', { name: ru.auth.register.saveAccount, exact: true })
  ).toBeEnabled();
  await expectKept();

  await page.getByRole('button', { name: ru.auth.register.saveWithGoogle }).click();
  await expect(page.getByText(ru.auth.register.upgradeEmailTaken)).toBeVisible();
  await expectKept();

  // The way on from the refusal still ends at the same place.
  await submitRegistration(page, newEmail());
  await expect(page).toHaveURL(`${PLAIN_ORIGIN}/categories/favorites`);
  expect(await sessionOf(context)).toMatchObject({ id: guest.userId, isGuest: false });
  await context.close();
});

test('a blocked storage does not break the return', async ({ browser, db }) => {
  const context = await openBrowser(browser);
  await context.addInitScript(() => {
    for (const name of ['sessionStorage', 'localStorage']) {
      Object.defineProperty(window, name, {
        get() {
          throw new DOMException('The operation is insecure.', 'SecurityError');
        },
      });
    }
  });
  const guest = await startGuest(db, context);
  const address = await dairyPath(db, guest.listId);
  const page = await context.newPage();
  await page.goto(address);
  await page.getByTestId('product-card').first().click();
  await page.getByRole('button', { name: ru.catalog.shared.addFavorite }).first().click();
  await createAccount(page).click();
  await submitRegistration(page, newEmail());
  await expect(page).toHaveURL(PLAIN_ORIGIN + address);
  await expect(page.getByTestId('product-card').first()).toBeVisible();
  expect(await sessionOf(context)).toMatchObject({ id: guest.userId, isGuest: false });
  await context.close();
});

for (const [name, address] of [
  ['foreign', 'https://evil.example/lists'],
  ['513 characters long', `/${'a'.repeat(512)}`],
] as const) {
  test(`a return address that is ${name} leads to the default page`, async ({ browser, db }) => {
    const context = await openBrowser(browser);
    await startGuest(db, context);
    const page = await context.newPage();
    await page.goto(register(address));
    await submitRegistration(page, newEmail());
    await expect(page).toHaveURL(`${PLAIN_ORIGIN}/`);
    await context.close();
  });
}

test('the sign-in tells a guest what stays behind, and mixes nothing', async ({ browser, db }) => {
  const person = await createPerson(db, 'Owner');
  const own = await db.list.create({
    data: { userId: person.id, name: 'Дача', isActive: true },
  });
  const context = await openBrowser(browser);
  const guest = await startGuest(db, context);
  const [before, theirs] = [await dataOf(db, guest.userId), await dataOf(db, person.id)];

  const page = await context.newPage();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/auth/session', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/login?callbackUrl=%2Fhistory');
  const [password, google] = [ru.auth.login.submit, ru.auth.login.google].map((name) =>
    page.getByRole('button', { name, exact: true })
  );
  await expect(password).toBeDisabled();
  await expect(google).toBeDisabled();
  await expect(page.getByText(ru.guest.login.notice)).toHaveCount(0);
  release();
  await expect(page.getByText(ru.guest.login.notice)).toBeVisible();
  await expect(password).toBeEnabled();
  await expect(google).toBeEnabled();
  await expect(page.getByRole('link', { name: ru.guest.login.createAccount })).toHaveAttribute(
    'href',
    register('/history')
  );

  await signIn(page, person.email);
  await expect(page).toHaveURL(`${PLAIN_ORIGIN}/history`);
  await expect(page.getByText(ru.history.empty.title)).toBeVisible();
  await page.goto('/lists');
  await expect(page.getByText(own.name)).toBeVisible();
  await expect(page.getByText(before[0][0].name)).toHaveCount(0);
  expect(await sessionOf(context)).toMatchObject({ id: person.id, isGuest: false });
  expect(await dataOf(db, guest.userId)).toEqual(before);
  expect(await dataOf(db, person.id)).toEqual(theirs);
  await context.close();
});

const PEOPLE = ['visitor', 'guest', 'account'] as const;
for (const who of PEOPLE) {
  test(`nothing flashes while the session of a ${who} is on its way`, async ({ browser, db }) => {
    const context = await openBrowser(browser);
    let listId = 'none';
    if (who === 'guest') {
      const guest = await startGuest(db, context);
      listId = guest.listId;
      // The import belongs to the page of an empty list as well.
      await db.item.delete({ where: { id: guest.itemId } });
    }
    if (who === 'account') {
      const person = await createPerson(db, null);
      listId = (await db.list.create({ data: { userId: person.id, name: 'Дом', isActive: true } }))
        .id;
      const { csrfToken } = await (await context.request.get('/api/auth/csrf')).json();
      await context.request.post('/api/auth/callback/credentials', {
        form: { csrfToken, email: person.email, password: PASSWORD, json: 'true' },
      });
      expect(await sessionOf(context)).toMatchObject({ id: person.id });
    }

    const page = await context.newPage();
    const closed = watchClosed(page);
    let release = () => {};
    await page.route('**/api/auth/session', async (route) => {
      await new Promise<void>((resolve) => (release = resolve));
      await route.continue();
    });
    const controls = {
      offer: page.getByText(ru.guest.offer.title),
      star: page.getByRole('button', { name: ru.catalog.shared.addFavorite }),
      own: page.getByRole('button', { name: ru.catalog.products.addOwn }),
      create: page.getByRole('button', { name: ru.catalog.search.createWithAi }),
      ownText: page.getByText(ru.guest.search.ownProducts),
      import: page.getByRole('button', { name: ru.lists.emptyState.importFromText }),
    };
    type Control = keyof typeof controls;
    type Shown = Record<(typeof PEOPLE)[number], readonly Control[]>;
    const names = Object.keys(controls) as Control[];
    const expectOnly = async (shown: readonly Control[]) => {
      for (const name of shown) await expect(controls[name].first(), name).toBeVisible();
      for (const name of names.filter((name) => !shown.includes(name))) {
        expect(await controls[name].count(), `${name} for a ${who} at ${page.url()}`).toBe(0);
      }
    };
    const PAGES: [string, Shown][] = [
      ['/history', { visitor: [], guest: ['offer'], account: [] }],
      ['/categories/favorites', { visitor: [], guest: ['offer'], account: [] }],
      [await dairyPath(db, listId), { visitor: [], guest: ['star'], account: ['star', 'own'] }],
      ['/categories', { visitor: [], guest: ['ownText'], account: ['create'] }],
    ];
    if (who !== 'visitor') {
      PAGES.push([`/lists/${listId}`, { visitor: [], guest: [], account: ['import'] }]);
    }
    for (const [address, shown] of PAGES) {
      closed.length = 0;
      release = () => {};
      await page.goto(address);
      if (address === '/categories') {
        await page.getByPlaceholder(ru.catalog.search.placeholder).fill('qwertyuiop');
      }
      // Long enough for a search and for every request a mounted page sends.
      await page.waitForTimeout(700);
      await expectOnly([]);
      expect(closed, address).toEqual([]);
      const answered = page.waitForResponse('**/api/auth/session');
      release();
      await answered;
      if (address === '/categories') {
        // The page is mounted again when the person becomes known, and a text typed before is lost.
        // The bottom navigation has its links only after that.
        await expect(
          page
            .locator('nav')
            .getByRole('link', { name: who === 'visitor' ? ru.nav.login : ru.nav.account })
        ).toBeVisible();
        await page.getByPlaceholder(ru.catalog.search.placeholder).fill('qwertyuiop');
        await expect(
          page.getByText(
            who === 'guest' ? ru.guest.search.ownProducts : ru.catalog.search.noResults
          )
        ).toBeVisible();
      }
      await page.waitForLoadState('networkidle');
      await expectOnly(shown[who]);
      if (who !== 'account') expect(closed, address).toEqual([]);
    }
    await context.close();
  });
}
