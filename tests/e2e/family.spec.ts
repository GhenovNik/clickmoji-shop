import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PrismaClient } from '../../src/test/playwright-prisma';
import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { LOCALE_COOKIE, type Locale } from '../../src/i18n/config';
import type { Messages } from '../../src/i18n/messages';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import { decodeQr } from '../../src/test/decode-qr';
import {
  createPerson,
  ensureCatalogue,
  FAMILY_DB_ENV,
  FAMILY_OFF_ORIGIN,
  FAMILY_ON_ORIGIN,
  FAMILY_PASSWORD,
  familyDatabaseUrl,
} from './fixtures/family-db';
import { startFakeProvider } from './fixtures/family-provider';

// AGE-2097, AC-6 and AC-12: two people, two browsers, the real server and database. Started by
// playwright.family.config.ts only. FAMILY_E2E_SHOTS names a folder for the pictures, and
// FAMILY_E2E_VIDEO one for the recordings of the walk.
base.skip(!process.env[FAMILY_DB_ENV], 'Needs the database of playwright.family.config.ts');

const messagesOf = (locale: Locale) =>
  Object.fromEntries(
    (['account', 'auth', 'catalog', 'common', 'family', 'lists', 'nav'] as const).map((part) => [
      part,
      JSON.parse(
        readFileSync(path.join(process.cwd(), `src/i18n/messages/${locale}/${part}.json`), 'utf8')
      ),
    ])
  ) as Pick<Messages, 'account' | 'auth' | 'catalog' | 'common' | 'family' | 'lists' | 'nav'>;

const PHONE = { width: 375, height: 812 };
const shots = process.env.FAMILY_E2E_SHOTS;
const videos = process.env.FAMILY_E2E_VIDEO;

type Provider = Awaited<ReturnType<typeof startFakeProvider>>;
const test = base.extend<object, { db: PrismaClient; provider: Provider }>({
  provider: [
    async ({}, use) => {
      const provider = await startFakeProvider();
      await use(provider);
      await provider.close();
    },
    { scope: 'worker' },
  ],
  db: [
    async ({}, use) => {
      const db = new PrismaClient({
        adapter: createPrismaPgAdapter(familyDatabaseUrl(process.env[FAMILY_DB_ENV])),
      });
      await ensureCatalogue(db);
      await use(db);
      await db.$disconnect();
    },
    { scope: 'worker' },
  ],
});

type Person = Awaited<ReturnType<typeof createPerson>>;

async function openBrowser(
  browser: Browser,
  locale: Locale,
  video?: string,
  origin = FAMILY_ON_ORIGIN
) {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: PHONE,
    screen: PHONE,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale,
    serviceWorkers: 'block',
    permissions: ['clipboard-read', 'clipboard-write'],
    ...(videos && video && { recordVideo: { dir: path.join(videos, video), size: PHONE } }),
  });
  await context.addCookies([{ name: LOCALE_COOKIE, value: locale, url: origin }]);
  return context;
}

// Every person signs in from an address of their own, as people do. From one address the app
// allows 20 sign-ins in 10 minutes, and this file makes more. 203.0.113.0/24 is for examples.
let lastAddress = 0;

async function signIn(context: BrowserContext, { email }: Person) {
  const { csrfToken } = await (await context.request.get('/api/auth/csrf')).json();
  const answer = await context.request.post('/api/auth/callback/credentials', {
    form: { csrfToken, email, password: FAMILY_PASSWORD, json: 'true' },
    headers: { 'x-forwarded-for': `203.0.113.${++lastAddress}` },
  });
  expect(answer.ok()).toBe(true);
}

async function shoot(page: Page, name: string, fullPage = false) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState('networkidle');
  await page.screenshot({
    path: path.join(shots, `${name}.png`),
    animations: 'disabled',
    // The badges of a development server are not a part of the screen.
    style: 'nextjs-portal, .tsqd-parent-container { display: none }',
    fullPage,
  });
}

/** The row of the account page that opens the sheet of the family. */
const familyRowOf = (page: Page, t: Pick<Messages, 'family'>) =>
  page.getByRole('button', { name: t.family.sheet.title });
const unreadText = (t: Pick<Messages, 'family'>, count: number) =>
  t.family.notifications.unread.replace('{count}', String(count));
const noticesOf = (page: Page, t: Pick<Messages, 'family'>) =>
  page.getByRole('dialog').getByRole('region', { name: t.family.notifications.title });

/** A picture nobody took: it stands for the own photo of an invented person. */
const inventedPhoto = () =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
        <rect width="512" height="512" fill="#0e7490"/>
        <circle cx="256" cy="200" r="96" fill="#fde68a"/>
        <circle cx="256" cy="512" r="190" fill="#f97316"/>
      </svg>`
    )
  )
    .jpeg()
    .toBuffer();

/**
 * The name a person reads in Spanish: the stored one, else that of the dictionary for this pair of
 * names, else the English one. Read from the file and not through the code under test.
 */
function spanishNameOf(names: {
  productName: string | null;
  productNameEn: string | null;
  productNameEs: string | null;
}) {
  const dictionary: { ru: string; en: string; es: string }[] = JSON.parse(
    readFileSync(path.join(process.cwd(), 'src/i18n/catalog-es.json'), 'utf8')
  );
  const translated = dictionary.find(
    ({ ru, en }) => ru === names.productName && en === names.productNameEn
  );
  return names.productNameEs ?? translated?.es ?? names.productNameEn;
}

/** Seven products of three categories; the first one has a variant to choose. */
async function chooseProducts(db: PrismaClient) {
  const categories = await db.category.findMany({
    orderBy: { order: 'asc' },
    include: {
      products: {
        orderBy: [{ imageUrl: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }],
        include: { variants: true },
      },
    },
  });
  const withVariant = categories.find(({ products }) => products.some((p) => p.variants.length))!;
  const first = withVariant.products.find((product) => product.variants.length)!;
  const others = categories.filter(({ id }) => id !== withVariant.id && categories.length > 1);
  return {
    variant: { category: withVariant, product: first, variant: first.variants[0] },
    batches: others
      .filter(({ products }) => products.length >= 3)
      .slice(0, 2)
      .map((category) => ({ category, products: category.products.slice(0, 3) })),
  };
}

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`prepared, bought by the other, completed: ${locale}`, async ({ browser, db }) => {
    const t = messagesOf(locale);
    const count = (text: string, values: Record<string, string | number>) =>
      text.replace(/\{(\w+)\}/g, (_all, key: string) => String(values[key]));
    const names = {
      ru: ['Анна', 'Борис', 'Дом у реки', 'На ужин', 'спелые'],
      en: ['Anna', 'Boris', 'River house', 'For supper', 'ripe ones'],
      es: ['Ana', 'Boris', 'Casa del río', 'Para la cena', 'maduros'],
    }[locale];
    const [authorName, buyerName, familyName, listName, note] = names;

    const author = await createPerson(db, authorName);
    const buyer = await createPerson(db, buyerName);
    const authorContext = await openBrowser(browser, locale, `${locale}-author`);
    const buyerContext = await openBrowser(browser, locale, `${locale}-buyer`);
    await signIn(authorContext, author);
    const a = await authorContext.newPage();
    const b = await buyerContext.newPage();
    const step = (page: Page, name: string) => shoot(page, `375-${locale}-${name}`);

    // --- The family and the invitation.
    await a.goto('/account');
    const familyRow = a.getByRole('button', { name: t.family.sheet.title });
    await step(a, '01-account');
    await familyRow.click();
    await step(a, '02-sheet-without-family');
    await a.getByRole('button', { name: t.family.sheet.create }).click();
    await a.getByLabel(t.family.sheet.nameLabel).fill(familyName);
    await a.getByRole('button', { name: t.family.sheet.create }).click();
    await expect(a.getByText(`${authorName} · ${t.family.sheet.you}`)).toBeVisible();
    await a.getByRole('button', { name: t.family.sheet.invite }).click();
    await a.getByRole('button', { name: t.family.invite.create }).click();
    const qr = a.getByRole('dialog').locator('svg[role="img"]');
    await expect(qr).toBeVisible();
    await a.getByRole('button', { name: t.account.share.copy }).click();
    await expect(a.getByText(t.account.share.copied)).toBeVisible();
    const link = await a.evaluate(() => navigator.clipboard.readText());
    expect(link).toMatch(new RegExp(`^${FAMILY_ON_ORIGIN}/family/join#[\\w-]{43}$`));
    expect(await decodeQr(await qr.screenshot())).toBe(link);
    await step(a, '03-invitation');

    // --- The other person opens it signed out, signs in and joins by a press.
    await b.goto(link);
    await expect(b.getByRole('heading', { name: t.family.join.title })).toBeVisible();
    await expect(b).toHaveURL(`${FAMILY_ON_ORIGIN}/family/join`);
    await step(b, '04-invitation-signed-out');
    await b.getByRole('main').getByRole('link', { name: t.family.join.signIn }).click();
    await b.locator('#email').fill(buyer.email);
    await b.locator('#password').fill(FAMILY_PASSWORD);
    await b.locator('button[type="submit"]').click();
    const join = b.getByRole('button', { name: t.family.join.submit });
    await expect(join).toBeVisible();
    expect(await db.familyMember.count({ where: { userId: buyer.id } })).toBe(0);
    await step(b, '05-invitation');
    await join.click();
    await expect(b).toHaveURL(`${FAMILY_ON_ORIGIN}/lists/family`);
    await expect(b.getByText(familyName)).toBeVisible();

    // --- The sheet of the organizer shows the new member without a reload.
    await a.getByRole('button', { name: t.family.sheet.back }).click();
    await expect(a.getByRole('dialog').getByText(buyerName, { exact: true })).toBeVisible();
    await expect(a.getByText(buyer.email)).toHaveCount(0);
    await step(a, '06-members');
    await a.getByRole('button', { name: t.common.close, exact: true }).click();
    await expect(familyRow).toContainText('2');

    // --- The author prepares the list.
    await a.goto('/lists');
    await a.getByRole('link', { name: t.family.lists.family, exact: true }).click();
    // The personal page has the same button: wait until that page is gone.
    await expect(a).toHaveURL(`${FAMILY_ON_ORIGIN}/lists/family`);
    await a.getByRole('button', { name: t.lists.listsPage.newList }).click();
    await a.getByPlaceholder(t.lists.createModal.namePlaceholder).fill(listName);
    await a.getByRole('button', { name: t.lists.createModal.create, exact: true }).click();
    await expect(a.getByRole('heading', { level: 1 })).toContainText(listName);
    const { id: listId } = await db.familyList.findFirstOrThrow({
      where: { authorId: author.id },
    });
    const listUrl = `${FAMILY_ON_ORIGIN}/lists/family/${listId}`;
    await expect(a).toHaveURL(listUrl);

    const { variant, batches } = await chooseProducts(db);
    for (const { category, products } of [
      { category: variant.category, products: [variant.product] },
      ...batches,
    ]) {
      await a.locator('a[href^="/categories?familyListId="]').click();
      await expect(a.getByText(t.family.list.addingTo)).toBeVisible();
      await a.locator(`a[href*="/categories/${category.id}/products"]`).click();
      for (const product of products) {
        const card = a
          .getByTestId('product-card')
          // The English name is on the card in every language.
          .filter({ has: a.getByText(product.nameEn, { exact: true }) })
          .first();
        if (product.id === variant.product.id) {
          await card.locator('..').locator('button[aria-haspopup="dialog"]').click();
          await a
            .getByRole('dialog')
            .getByRole('button')
            .filter({ has: a.getByText(variant.variant.nameEn, { exact: true }) })
            .first()
            .click();
        } else {
          await card.click();
        }
      }
      if (category.id === batches[0].category.id) await step(a, '07-catalogue');
      await a.getByRole('button', { name: t.catalog.selectionBar.add, exact: true }).click();
      await expect(a).toHaveURL(listUrl);
    }
    const rows = (page: Page) => page.getByTestId('shopping-item');
    await expect(rows(a)).toHaveCount(7);
    const firstRow = rows(a).first();
    await firstRow.locator('button[data-swipe]').first().click();
    await firstRow.locator('input').fill(note);
    await firstRow.locator('input').press('Enter');
    await expect(firstRow.getByText(note)).toBeVisible();
    await step(a, '08-draft');

    // --- Nobody else sees the draft; publishing shows it to an open page within 10 seconds.
    await expect(b.getByText(listName)).toHaveCount(0);
    expect((await b.request.get(`/api/family/lists/${listId}`)).status()).toBe(404);
    await a.getByRole('button', { name: t.family.list.publish }).click();
    const who = a.getByRole('dialog', { name: t.family.buyer.title });
    await expect(who.getByRole('radio', { name: t.family.buyer.everyone })).toBeChecked();
    await expect(who.getByRole('radio')).toHaveCount(3);
    await who.getByRole('radio', { name: buyerName, exact: true }).check();
    await step(a, '09-who-will-buy');
    await who.getByRole('button', { name: t.family.list.publish }).click();
    const progress = (bought: number) => count(t.family.lists.progress, { bought, total: 7 });
    await expect(a.getByText(progress(0))).toBeVisible();
    await expect(a.getByText(count(t.family.buyer.chosen, { name: buyerName }))).toBeVisible();
    await step(a, '09-published-with-buyer');
    const card = b.getByRole('link', { name: listName });
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card).toContainText(progress(0));
    await expect(card).toContainText(t.family.buyer.chosenYou);
    await step(b, '09-family-lists');

    // --- The buyer sees the number and the notification, and opens the list from it.
    await b.goto('/account');
    await expect(familyRowOf(b, t)).toHaveAccessibleName(new RegExp(unreadText(t, 1)));
    await expect(familyRowOf(b, t)).toHaveAccessibleName(
      new RegExp(count(t.family.sheet.count, { count: 2 }))
    );
    await step(b, '09-unread-number');
    await familyRowOf(b, t).click();
    const told = noticesOf(b, t).getByRole('link');
    await expect(told).toHaveCount(1);
    await expect(told).toContainText(
      count(t.family.journal.other.list_published, { name: authorName })
    );
    await expect(told).toContainText(t.family.buyer.chosenYou);
    await expect
      .poll(() => db.familyNotification.count({ where: { listId, readAt: { not: null } } }))
      .toBe(1);
    await step(b, '09-notification');
    await told.click();
    await expect(b).toHaveURL(listUrl);

    // --- The other member buys six of seven; the author watches without a reload.
    await expect(rows(b)).toHaveCount(7);
    await expect(b.getByText(note)).toBeVisible();
    for (let bought = 1; bought <= 6; bought += 1) {
      await b.locator('[data-testid="shopping-item"] button[aria-pressed="false"]').first().click();
      await expect(b.getByText(progress(bought))).toBeVisible();
    }
    await expect(a.getByText(progress(6))).toBeVisible({ timeout: 10_000 });
    await step(b, '10-bought');
    await b.getByRole('button', { name: t.family.list.complete, exact: true }).click();
    const question = b.getByRole('dialog');
    await expect(question.getByText(progress(6))).toBeVisible();
    await expect(question.getByText(`${buyerName}: 6`)).toBeVisible();
    await step(b, '11-complete-question');
    await question.getByRole('button', { name: t.family.list.complete, exact: true }).click();
    const completedBy = count(t.family.list.completedBy, { name: buyerName });
    await expect(b.getByText(completedBy)).toBeVisible();

    // --- Completed for both, read only, and in its section.
    await expect(a.getByText(completedBy)).toBeVisible({ timeout: 10_000 });
    await expect(a.getByRole('textbox')).toHaveCount(0);
    await expect(rows(a).locator('button[aria-pressed]:enabled')).toHaveCount(0);
    await a.getByText(completedBy).scrollIntoViewIfNeeded();
    await step(a, '12-completed');
    await b.goto('/lists/family');
    await expect(b.getByRole('heading', { name: t.family.lists.completed })).toBeVisible();
    await step(b, '13-completed-section');

    // --- Buy again: a new draft of the person who pressed.
    await a.getByRole('button', { name: t.family.list.again }).click();
    await expect(a.getByText(t.family.list.draftHint)).toBeVisible();
    await expect(rows(a)).toHaveCount(7);
    await expect(rows(a).locator('button[aria-pressed="true"]')).toHaveCount(0);
    expect(await db.familyList.count({ where: { authorId: author.id } })).toBe(2);

    // --- The other member takes an own photo; the avatar sheet says who sees it.
    await b.goto('/account');
    await expect(familyRowOf(b, t)).toHaveAccessibleName(
      new RegExp(count(t.family.sheet.count, { count: 2 }))
    );
    await b.waitForLoadState('networkidle');
    await expect(familyRowOf(b, t)).not.toHaveAccessibleName(new RegExp(unreadText(t, 1)));
    await step(b, '13-number-is-gone');
    await b.getByRole('button', { name: t.account.avatar.change }).click();
    await expect(b.getByRole('dialog').getByText(t.family.avatar.visible)).toBeVisible();
    await b.getByRole('dialog').getByText(t.family.avatar.visible).scrollIntoViewIfNeeded();
    await step(b, '14-avatar');
    const saved = await b.request.put('/api/account/photo', { data: await inventedPhoto() });
    expect(saved.status()).toBe(200);
    const photo: string = (await saved.json()).user.image;
    expect(photo).toMatch(/^\/api\/account\/photo\//);

    // --- The author is told of the end, with the count and the buyers.
    await a.goto('/account');
    await expect(familyRowOf(a, t)).toHaveAccessibleName(new RegExp(unreadText(t, 1)));
    await familyRowOf(a, t).click();
    const ended = noticesOf(a, t).getByRole('link');
    await expect(ended).toHaveCount(1);
    await expect(ended).toContainText(
      count(t.family.journal.other.list_completed, { name: buyerName })
    );
    await expect(ended).toContainText(progress(6));
    await expect(ended).toContainText(`${buyerName}: 6`);
    await expect(ended).toHaveAttribute('href', `/lists/family/${listId}`);
    await step(a, '14-notification-of-the-end');
    await expect
      .poll(() => db.familyNotification.count({ where: { listId, readAt: null } }))
      .toBe(0);
    expect(await db.familyNotification.count({ where: { listId } })).toBe(2);

    // --- The journal: who did what and when, the newest first, with the photo of the buyer.
    const openJournal = async (page: Page) => {
      await page.goto('/account');
      await page.getByRole('button', { name: t.family.sheet.title }).click();
      const journal = page.getByRole('region', { name: t.family.journal.title });
      await expect(journal.getByRole('heading', { name: t.family.journal.today })).toBeVisible();
      return journal;
    };
    const entry = (text: string, values: Record<string, string>) =>
      count(text.replace(/<\/?quoted>/g, ''), values);
    const journal = await openJournal(a);
    const entries = journal.getByRole('listitem');
    // The family, the member, the published list, six products and the end of the shopping.
    await expect(entries).toHaveCount(10);
    await expect(entries.first()).toContainText(
      entry(t.family.journal.other.list_completed, { name: buyerName })
    );
    await expect(entries.first()).toContainText(count(t.family.journal.list, { name: listName }));
    await expect(entries.first()).toContainText(progress(6));
    await expect(entries.first().locator('time')).toHaveText(/\d{1,2}:\d{2}/);
    await expect(entries.nth(7)).toContainText(t.family.journal.own.list_published);
    await expect(entries.last()).toContainText(t.family.journal.own.family_created);
    const [bought] = await db.familyEvent.findMany({
      where: { listId, type: 'item_bought' },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    const product = {
      ru: bought.productName,
      en: bought.productNameEn,
      es: spanishNameOf(bought),
    }[locale]!;
    await expect(entries.nth(1)).toContainText(
      entry(t.family.journal.other.item_bought, { name: buyerName, product })
    );
    const pictureWidth = (page: Page) =>
      page
        .getByRole('dialog')
        .locator(`img[src*="${photo}"]`)
        .last()
        .evaluate((image: HTMLImageElement) => (image.complete ? image.naturalWidth : 0));
    await expect.poll(() => pictureWidth(a)).toBeGreaterThan(0);
    await step(a, '15-sheet');
    await journal.evaluate((node) => node.scrollIntoView({ block: 'start' }));
    await step(a, '16-journal');
    await entries.last().scrollIntoViewIfNeeded();
    await step(a, '17-journal-end');

    const own = (await openJournal(b)).getByRole('listitem');
    await expect(own.first()).toContainText(t.family.journal.own.list_completed);
    await expect(own.nth(8)).toContainText(t.family.journal.own.member_joined);
    await own.first().scrollIntoViewIfNeeded();
    await step(b, '18-journal-of-the-buyer');
    // Nobody without the family gets the photo.
    expect((await b.request.get(photo)).status()).toBe(200);
    expect((await a.request.get(photo)).status()).toBe(200);
    const stranger = await openBrowser(browser, locale);
    await signIn(stranger, await createPerson(db, 'Stranger'));
    expect((await stranger.request.get(photo)).status()).toBe(404);
    await stranger.close();

    const [stored] = await db.familyList.findMany({
      where: { id: listId },
      include: { items: true },
    });
    expect(stored.completedById).toBe(buyer.id);
    expect(stored.items.filter(({ purchasedById }) => purchasedById === buyer.id)).toHaveLength(6);
    expect(stored.items.filter(({ variantId }) => variantId)).toHaveLength(1);
    // The personal lists of both are as new accounts have them.
    expect(
      await db.item.count({ where: { list: { userId: { in: [author.id, buyer.id] } } } })
    ).toBe(0);
    await authorContext.close();
    await buyerContext.close();
  });
}

/**
 * What does not fit or is too small in `scope`. The rows, the headings of the categories and the
 * choice of the view belong to the present list screen: their size is not a matter of this file,
 * but they must not leave the screen either.
 */
const layoutProblems = (scope: Locator) =>
  scope.evaluate(async (root) => {
    const problems: string[] = [];
    const page = document.documentElement;
    // The buttons of the import window move to a new size of the text over a moment.
    const ends = document.getAnimations().filter(({ effect }) => {
      const { iterations } = effect?.getTiming() ?? {};
      return iterations !== Infinity;
    });
    await Promise.allSettled(ends.map(({ finished }) => finished));
    if (page.scrollWidth > page.clientWidth) problems.push(`page is ${page.scrollWidth} px wide`);
    // The name of a product must stay readable next to the buttons of its row.
    for (const row of root.querySelectorAll('[data-testid="shopping-item"]')) {
      const name = row.querySelector('.font-bold')!;
      const { width } = name.getBoundingClientRect();
      // A short name may need less than that.
      if (width < Math.min(32, name.scrollWidth - 1))
        problems.push(`a product name is ${width} px wide`);
    }
    const present =
      '[data-testid="shopping-item"] *, [role="group"] > button, h2 > button, h3 > button';
    for (const node of root.querySelectorAll('*')) {
      const box = node.getBoundingClientRect();
      // Text for a screen reader only is one hidden pixel.
      if (box.width <= 1 || box.height <= 1) continue;
      const name = `<${node.tagName.toLowerCase()}> ${(node.getAttribute('aria-label') ?? node.textContent ?? '').slice(0, 40)}`;
      if (box.left < -0.5 || box.right > page.clientWidth + 0.5) {
        if (!node.closest('.truncate')) problems.push(`${name}: ${box.left}..${box.right}`);
      }
      if (
        node.matches('button, a') &&
        node.textContent?.trim() &&
        node.clientWidth &&
        node.scrollWidth > node.clientWidth + 1
      )
        problems.push(`${name}: the text is wider than the control`);
      // A finger meets a switch through its label.
      const area = (node.closest('label') ?? node).getBoundingClientRect();
      if (
        node.matches('button, a, input') &&
        !node.matches(present) &&
        (area.width < 43.9 || area.height < 43.9)
      )
        problems.push(`${name} is ${area.width}x${area.height}`);
    }
    return problems;
  });

/** Tab stands on every control of `scope` in turn, on the screen and not covered. */
async function expectKeyboardReachesAll(page: Page, scope: Locator) {
  // A group of radio buttons is one stop: the chosen one. The arrows go through the others.
  const controls = scope.locator(
    'button:enabled:visible, a[href]:visible, select:enabled:visible, textarea:enabled:visible, input:enabled:visible:not([type="radio"]:not(:checked))'
  );
  const total = await controls.count();
  expect(total).toBeGreaterThan(0);
  await controls.first().focus();
  for (let index = 0; index < total; index += 1) {
    const control = controls.nth(index);
    await expect(control).toBeFocused();
    await expect(control).toBeInViewport();
    if (index < total - 1) await page.keyboard.press('Tab');
  }
}

type Family = { familyId: string; draft: string; published: string; completed: string };

const LONG_PRODUCT =
  'Варенье из лепестков чайной розы Оченьдлинноеназваниебезпробеловвсемьесемьдесят';

/** A product of the family as its service writes it. */
const createFamilyProduct = (db: PrismaClient, familyId: string, name: string, nameEn: string) =>
  db.$transaction(async (tx) => {
    const { id: categoryId } = await tx.category.findFirstOrThrow({ orderBy: { order: 'asc' } });
    await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${familyId}, true)`;
    return tx.product.create({
      data: { name, nameEn, emoji: '', categoryId, isGlobal: false, familyId },
      select: { id: true },
    });
  });

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`a product of the family: made, found by the other, deleted: ${locale}`, async ({
    browser,
    db,
    provider,
  }) => {
    const t = messagesOf(locale);
    const [authorName, otherName, typed] = {
      ru: ['Анна', 'Борис', 'Варенье из роз'],
      en: ['Anna', 'Boris', 'Rose petal jam'],
      es: ['Ana', 'Boris', 'Mermelada de rosas'],
    }[locale];
    const author = await createPerson(db, authorName);
    const other = await createPerson(db, otherName);
    const { familyId, published, draft } = await longFamily(db, author, other);
    await db.familyList.update({ where: { id: published }, data: { name: 'ClickMoji' } });
    const listPath = `/lists/family/${published}`;
    const category = await db.category.findFirstOrThrow({ orderBy: { order: 'asc' } });
    const pages: Page[] = [];
    for (const person of [author, other]) {
      const context = await openBrowser(browser, locale);
      await signIn(context, person);
      pages.push(await context.newPage());
    }
    const [a, b] = pages;
    const step = (page: Page, name: string) => shoot(page, `375-${locale}-${name}`);
    const field = (page: Page) =>
      page.getByRole('textbox', { name: t.family.list.searchPlaceholder });
    const main = a.getByRole('main');

    // --- The search finds nothing; the form says whose catalogue it is before anything is saved.
    await a.goto(listPath);
    await field(a).fill(typed);
    await expect(a.getByText(t.family.list.nothingFound)).toBeVisible();
    await step(a, '20-nothing-found');
    provider.draft = {
      nameRu: 'Варенье из роз',
      nameEn: 'Rose petal jam',
      categoryName: category.nameEn,
    };
    const asked = provider.asked;
    await a.getByRole('button', { name: t.catalog.search.createWithAi }).click();
    await expect(a.getByText(t.family.product.catalogue)).toBeVisible();
    expect(provider.asked).toBe(asked + 1);
    expect(await db.product.count({ where: { familyId } })).toBe(0);
    for (const width of [320, 375, 390, 430]) {
      for (const scale of [100, 200]) {
        await a.setViewportSize({ width, height: PHONE.height });
        await a.evaluate((size) => {
          document.documentElement.style.fontSize = size;
        }, `${scale}%`);
        expect.soft(await layoutProblems(main), `form, ${width} px, text ${scale} %`).toEqual([]);
      }
    }
    await a.evaluate(() => (document.documentElement.style.fontSize = ''));
    await a.setViewportSize(PHONE);
    await a.getByText(t.family.product.catalogue).scrollIntoViewIfNeeded();
    await step(a, '21-form-names-the-family');
    await expectKeyboardReachesAll(a, a.getByRole('group', { name: t.catalog.createForm.title }));
    await a.keyboard.press('Enter');
    await expect(a.getByText(t.common.pendingEmoji.providerUnavailable)).toHaveCount(0);
    await expect(a.getByRole('button', { name: t.common.pendingEmoji.generate })).toBeVisible();
    await step(a, '22-created');
    const [made, ...more] = await db.product.findMany({ where: { familyId } });
    expect(more).toEqual([]);
    expect(made).toMatchObject({ nameEn: 'Rose petal jam', isGlobal: false, createdById: null });
    if (locale === 'es') expect(made.nameEs).toBe(typed);
    expect(provider.asked).toBe(asked + 1);
    await expect(a.getByTestId('shopping-item')).toHaveCount(8);

    // --- The other member finds it in the family list, and not in the personal search.
    await b.goto(listPath);
    await field(b).fill(typed);
    const remove = b.getByRole('button', {
      name: t.family.product.delete.replace('{name}', typed),
    });
    await expect(remove).toBeVisible();
    await step(b, '23-found-by-the-other');
    const personal = await b.request.get(`/api/search?q=${encodeURIComponent(typed)}`);
    expect(personal.status()).toBe(200);
    expect(await personal.text()).not.toContain(made.id);

    // --- The basket asks first and adds nothing; the focus comes back to it.
    await remove.click();
    const question = b.getByRole('dialog');
    await expect(question.getByText(t.family.product.deleteHint)).toBeVisible();
    await step(b, '24-delete-question');
    await question.getByRole('button', { name: t.common.cancel }).click();
    await expect(remove).toBeFocused();
    await b.keyboard.press('Enter');
    await expect(question).toBeVisible();
    await b.keyboard.press('Escape');
    await expect(remove).toBeFocused();
    expect(await db.familyItem.count({ where: { listId: published } })).toBe(8);
    await remove.click();
    await question.getByRole('button', { name: t.common.delete, exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(remove).toHaveCount(0);
    await expect(b.getByText(t.family.list.nothingFound)).toBeVisible();
    expect(await db.product.count({ where: { familyId } })).toBe(0);

    // --- The name stays in the list, and the journal tells who deleted the product.
    await b.keyboard.press('Escape');
    const row = b.getByTestId('shopping-item').filter({ hasText: typed });
    await expect(row).toBeVisible();
    // The row moves to the products without a category while the list is read again.
    await expect(() => row.scrollIntoViewIfNeeded({ timeout: 1_000 })).toPass();
    await step(b, '25-the-name-stays');
    await a.goto('/account');
    await a.getByRole('button', { name: t.family.sheet.title }).click();
    const text = t.family.journal.other.product_deleted
      .replace(/<\/?quoted>/g, '')
      .replace('{name}', otherName)
      .replace('{product}', typed);
    const entry = a.locator('li[data-entry]').filter({ hasText: text });
    await expect(entry).toBeVisible();
    await entry.scrollIntoViewIfNeeded();
    await step(a, '26-journal');

    // --- A long name next to the basket, and the question about it.
    const long = await createFamilyProduct(db, familyId, LONG_PRODUCT, LONG_PRODUCT);
    await a.goto(`/lists/family/${draft}`);
    await field(a).fill('Варенье из лепестков');
    const basket = a.getByRole('button', {
      name: t.family.product.delete.replace('{name}', LONG_PRODUCT),
    });
    await expect(basket).toBeVisible();
    const sizes = async (name: string, scope: Locator) => {
      for (const width of [320, 375, 390, 430]) {
        for (const scale of [100, 200]) {
          await a.setViewportSize({ width, height: PHONE.height });
          await a.evaluate((size) => {
            document.documentElement.style.fontSize = size;
          }, `${scale}%`);
          expect
            .soft(await layoutProblems(scope), `${name}, ${width} px, text ${scale} %`)
            .toEqual([]);
          if (width === 320) await shoot(a, `layout-${name}-${locale}-${width}-text${scale}`);
        }
      }
      await a.evaluate(() => (document.documentElement.style.fontSize = ''));
      await a.setViewportSize(PHONE);
    };
    await sizes('long-row', main);
    const box = (await basket.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await basket.click();
    const about = a.getByRole('dialog');
    await expect(about.getByText(LONG_PRODUCT)).toBeVisible();
    await sizes('long-question', about);
    await expectKeyboardReachesAll(a, about);

    // --- Another member was first: the usual refusal, and one entry in the journal.
    expect((await b.request.delete(`/api/family/products/${long.id}`)).status()).toBe(200);
    await about.getByRole('button', { name: t.common.delete, exact: true }).click();
    await expect(about.getByRole('alert')).toHaveText(t.family.errors.productNotFound);
    await step(a, '27-already-deleted');
    await about.getByRole('button', { name: t.common.cancel }).click();
    await expect(basket).toHaveCount(0);
    await expect(field(a)).toBeFocused();
    const events = { familyId, type: 'product_deleted' };
    expect(await db.familyEvent.count({ where: events })).toBe(2);
    expect(await db.familyRemoval.count({ where: { familyId } })).toBe(2);
    for (const page of pages) await page.context().close();
  });
}

/** A family of two, with the named people signed in, each in a browser of their own. */
async function homeOfTwo(browser: Browser, db: PrismaClient, locale: Locale, video?: string) {
  const [firstName, secondName, familyName] = {
    ru: ['Анна', 'Борис', 'Дом у реки'],
    en: ['Anna', 'Boris', 'River house'],
    es: ['Ana', 'Boris', 'Casa del río'],
  }[locale];
  const people = [await createPerson(db, firstName), await createPerson(db, secondName)];
  const { id: familyId } = await db.family.create({ data: { name: familyName } });
  const pages: Page[] = [];
  for (const [index, person] of people.entries()) {
    await db.familyMember.create({
      data: { familyId, userId: person.id, joinedAt: new Date(Date.now() - 60_000 + index) },
    });
    const context = await openBrowser(browser, locale, video && `${video}-${index + 1}`);
    await signIn(context, person);
    pages.push(await context.newPage());
  }
  const listOf = async (name: string, publishedAt: Date | null) =>
    (
      await db.familyList.create({
        data: { familyId, authorId: people[0].id, name, publishedAt },
      })
    ).id;
  return { people, familyId, familyName, pages, listOf };
}

/** What a page sends that can write or cost something, and every search of words. */
function importTraffic(page: Page) {
  const sent: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith('/api/') || pathname.startsWith('/api/auth')) return;
    if (request.method() !== 'GET' || pathname.endsWith('/search'))
      sent.push(`${request.method()} ${pathname}`);
  });
  return sent;
}

for (const locale of ['ru', 'en', 'es'] as const) {
  test(`a text becomes rows of a family list: ${locale}`, async ({ browser, db, provider }) => {
    const t = messagesOf(locale);
    const copy = t.lists.importModal;
    const { listName, text, jam, milk, cheese } = {
      ru: {
        listName: 'На ужин',
        text: ['Молоко 2 л', 'Сыр', 'Варенье из роз 1 банка'],
        jam: 'Варенье из роз',
        milk: 'Молоко',
        cheese: 'Сыр',
      },
      en: {
        listName: 'For supper',
        text: ['Milk 2 l', 'Cheese', 'Rose petal jam 1 jar'],
        jam: 'Rose petal jam',
        milk: 'Milk',
        cheese: 'Cheese',
      },
      es: {
        listName: 'Para la cena',
        text: ['Leche 2 l', 'Queso', 'Mermelada de rosas 1 frasco'],
        jam: 'Mermelada de rosas',
        milk: 'Leche',
        cheese: 'Queso',
      },
    }[locale];
    const { familyId, familyName, pages, listOf } = await homeOfTwo(
      browser,
      db,
      locale,
      `${locale}-import`
    );
    const [a, b] = pages;
    const listId = await listOf(listName, null);
    const step = (page: Page, name: string) => shoot(page, `375-${locale}-${name}`);
    const category = await db.category.findFirstOrThrow({ orderBy: { order: 'asc' } });
    provider.draft = [
      {
        line: 1,
        nameRu: 'Варенье из роз',
        nameEn: 'Rose petal jam',
        categoryName: category.nameEn,
      },
    ];
    const asked = provider.asked;
    const itemsOf = () =>
      db.familyItem.findMany({ where: { listId }, orderBy: { createdAt: 'asc' } });

    // --- From the empty draft of the author; nothing is written before the press.
    await a.goto(`/lists/family/${listId}`);
    const sent = importTraffic(a);
    await a.getByRole('button', { name: t.lists.emptyState.importFromText }).click();
    const dialog = a.getByRole('dialog', { name: copy.title });
    await dialog.getByRole('textbox', { name: copy.textLabel }).fill(text.join('\n'));
    await step(a, '30-import-text');
    await dialog.getByRole('button', { name: copy.review, exact: true }).click();
    const target = t.family.import.target
      .replace('{list}', listName)
      .replace('{family}', familyName);
    await expect(dialog.getByText(target)).toBeVisible();
    await expect(dialog.getByRole('listitem')).toHaveCount(3);
    await a.waitForLoadState('networkidle');
    await step(a, '31-import-names-the-list');
    expect(sent.filter((one) => one.startsWith('POST'))).toEqual([]);
    expect(await itemsOf()).toEqual([]);
    expect(provider.asked).toBe(asked);

    // --- The known products arrive; the unknown one waits for a decision.
    await dialog.getByRole('button', { name: copy.import, exact: true }).click();
    await expect(dialog.getByText(copy.partialTitle)).toBeVisible();
    await expect(dialog.getByText(t.family.product.catalogue)).toBeVisible();
    await expect(dialog.getByText(target)).toBeVisible();
    expect(provider.asked).toBe(asked + 1);
    expect(await db.product.count({ where: { familyId } })).toBe(0);
    expect((await itemsOf()).map(({ productNameEn }) => productNameEn)).toEqual(['Milk', 'Cheese']);
    await dialog.getByText(t.family.product.catalogue).scrollIntoViewIfNeeded();
    await step(a, '32-import-new-product');
    await dialog.getByRole('button', { name: copy.createOne, exact: true }).click();
    await expect(dialog.getByText(copy.createdTitle)).toBeVisible();
    await step(a, '33-import-created');
    const [made, ...more] = await db.product.findMany({ where: { familyId } });
    expect(more).toEqual([]);
    expect(made).toMatchObject({ nameEn: 'Rose petal jam', isGlobal: false, createdById: null });
    expect(provider.asked).toBe(asked + 1);
    await dialog.getByRole('button', { name: copy.emojiLater, exact: true }).click();
    await expect(a.getByTestId('shopping-item')).toHaveCount(3);
    for (const name of [milk, cheese, jam]) {
      await expect(a.getByTestId('shopping-item').filter({ hasText: name })).toHaveCount(1);
    }
    await step(a, '34-import-in-the-list');

    // --- The draft is only the author's; published, the other member has all of it.
    expect((await b.request.get(`/api/family/lists/${listId}`)).status()).toBe(404);
    await a.getByRole('button', { name: t.family.list.publish }).click();
    await a.getByRole('dialog').getByRole('button', { name: t.family.list.publish }).click();
    await expect(a.getByRole('dialog')).toHaveCount(0);
    await b.goto(`/lists/family/${listId}`);
    await expect(b.getByTestId('shopping-item')).toHaveCount(3);
    await expect(b.getByTestId('shopping-item').filter({ hasText: jam })).toBeVisible();
    await expect(
      b
        .getByTestId('shopping-item')
        .filter({ hasText: milk })
        .getByText(/2 [лl]/)
    ).toBeVisible();
    await step(b, '35-import-seen-by-the-other');

    // --- The other one imports from the list screen, and the product of the family is a card now.
    await b.getByRole('button', { name: t.lists.listPage.importFromText }).click();
    const second = b.getByRole('dialog', { name: copy.title });
    // An import stores no Spanish name: the product shows its English one, as from a personal import.
    const shown = locale === 'es' ? made.nameEn : jam;
    await second.getByRole('textbox', { name: copy.textLabel }).fill(shown);
    await second.getByRole('button', { name: copy.review, exact: true }).click();
    await second.getByRole('button', { name: copy.import, exact: true }).click();
    await expect(second.getByText(copy.doneTitle)).toBeVisible();
    await expect(second).toHaveCount(0);
    expect(provider.asked).toBe(asked + 1);
    expect(await db.product.count({ where: { familyId } })).toBe(1);
    // Only the routes of the family were asked, for the words too.
    expect(sent.filter((one) => !one.includes(' /api/family/'))).toEqual([]);
    expect(sent).toContain(`POST /api/family/lists/${listId}/import`);
    for (const page of pages) await page.context().close();
  });
}

test('a photo becomes rows of a family list in the present way', async ({
  browser,
  db,
  provider,
}) => {
  const t = messagesOf('ru');
  const copy = t.lists.importModal;
  const { familyId, familyName, pages, listOf } = await homeOfTwo(browser, db, 'ru', 'ru-photo');
  const [a, b] = pages;
  const listId = await listOf('На дачу', new Date());
  const category = await db.category.findFirstOrThrow({ orderBy: { order: 'asc' } });
  provider.draft = [
    { line: 1, nameRu: 'Хлеб белый', nameEn: 'White bread', categoryName: category.nameEn },
    { line: 2, nameRu: 'Помидоры', nameEn: 'Tomatoes', categoryName: category.nameEn },
  ];
  await a.goto(`/lists/family/${listId}`);
  await b.goto(`/lists/family/${listId}`);
  // Not the author: any member may add to a published list.
  const sent = importTraffic(b);
  await b.getByRole('button', { name: t.lists.emptyState.importFromText }).click();
  const dialog = b.getByRole('dialog', { name: copy.title });
  await dialog
    .locator('input[type="file"]')
    .setInputFiles(path.join('tests/e2e/fixtures/pictures', 'list-ru.png'));
  await expect(dialog.getByText(copy.pictureDone)).toBeVisible({ timeout: 60_000 });
  await shoot(b, '375-ru-36-photo-text');
  // Neither the picture nor its text has gone anywhere.
  expect(sent).toEqual([]);
  await dialog.getByRole('button', { name: copy.review, exact: true }).click();
  await expect(
    dialog.getByText(
      t.family.import.target.replace('{list}', 'На дачу').replace('{family}', familyName)
    )
  ).toBeVisible();
  await shoot(b, '375-ru-37-photo-review');
  await dialog.getByRole('button', { name: copy.import, exact: true }).click();
  await expect(dialog.getByText(copy.partialTitle)).toBeVisible();
  await dialog.getByRole('button', { name: /Создать .*2/ }).click();
  await expect(dialog.getByText(copy.createdTitle)).toBeVisible();
  await shoot(b, '375-ru-38-photo-created');
  await dialog.getByRole('button', { name: copy.emojiLater, exact: true }).click();
  // The other member sees them without a reload.
  await expect(a.getByTestId('shopping-item')).toHaveCount(5, { timeout: 15_000 });
  await shoot(a, '375-ru-39-photo-seen-by-the-other');
  expect(await db.product.count({ where: { familyId } })).toBe(2);
  expect(sent.filter((one) => !one.includes(' /api/family/'))).toEqual([]);
  for (const page of pages) await page.context().close();
});

/** A family of both with one list of each kind, all names as long as they may be. */
async function longFamily(
  db: PrismaClient,
  author: Person,
  other: Person,
  buyer?: Person
): Promise<Family> {
  const { variant, batches } = await chooseProducts(db);
  const products = [variant.product, ...batches.flatMap((batch) => batch.products)];
  const { id: familyId } = await db.family.create({
    data: { name: 'Семья-с-очень-длинным-названием-которое-не-помещается-в-строку'.slice(0, 60) },
  });
  for (const [index, { id: userId }] of [author, other, ...(buyer ? [buyer] : [])].entries()) {
    await db.familyMember.create({
      data: { familyId, userId, joinedAt: new Date(Date.now() - 60_000 + index) },
    });
  }
  const listOf = async (publishedAt: Date | null, completedAt: Date | null) => {
    const { id } = await db.familyList.create({
      data: {
        familyId,
        authorId: author.id,
        name: 'Праздничныйужиндлявсейбольшойсемьи и гостей '.repeat(3).slice(0, 100),
        publishedAt,
        completedAt,
        completedById: completedAt && other.id,
        assigneeId: publishedAt && buyer?.id,
        items: {
          create: products.map((product, index) => ({
            productId: product.id,
            productName: product.name,
            productNameEn: product.nameEn,
            note: index === 0 ? 'Оченьдлиннаязаметкабезпробелов'.repeat(4) : null,
            addedById: author.id,
            isPurchased: publishedAt !== null && index % 2 === 0,
            purchasedById: publishedAt !== null && index % 2 === 0 ? other.id : null,
          })),
        },
      },
    });
    return id;
  };
  // More than one page of the journal: today, yesterday and last year, long names, no person, and a
  // type that this version does not know.
  const types = ['item_bought', 'item_added', 'list_completed', 'item_unmarked', 'member_removed'];
  await db.familyEvent.createMany({
    data: Array.from({ length: 34 }, (_, index) => {
      const type = { 3: 'member_account_deleted', 5: 'from_a_later_version' }[index];
      const product = products[index % products.length];
      return {
        familyId,
        type: type ?? types[index % types.length],
        actorId: index % 2 === 0 ? author.id : other.id,
        subjectId: type || index % types.length !== 4 ? null : other.id,
        listName: type
          ? null
          : 'Праздничныйужиндлявсейбольшойсемьи и гостей '.repeat(3).slice(0, 100),
        productName: `${product.name} ${'оченьдлинноеназваниепродукта'.repeat(3)}`.slice(0, 100),
        productNameEn: product.nameEn,
        data: { bought: 3, total: 7 },
        createdAt: new Date(Date.now() - [0, 1, 400][Math.floor(index / 12)] * 86_400_000 - index),
      };
    }),
  });
  const lists = {
    familyId,
    draft: await listOf(null, null),
    published: await listOf(new Date(), null),
    completed: await listOf(new Date(), new Date()),
  };
  const told = { recipientId: author.id, actorId: other.id };
  await db.familyNotification.createMany({
    data: [
      { ...told, listId: lists.published, event: 'list_published' },
      {
        ...told,
        listId: lists.completed,
        event: 'list_completed',
        data: {
          total: 7,
          bought: 6,
          buyers: [
            { userId: buyer?.id ?? null, count: 3 },
            { userId: other.id, count: 2 },
            { userId: author.id, count: 1 },
          ],
        },
      },
    ],
  });
  return lists;
}

for (const [part, locale] of (['family', 'import'] as const).flatMap((part) =>
  (['ru', 'en', 'es'] as const).map((locale) => [part, locale] as const)
)) {
  test(`every width, 200 % text, long names, keyboard: ${part}, ${locale}`, async ({
    browser,
    db,
    provider,
  }) => {
    const t = messagesOf(locale);
    const author = await createPerson(db, 'Константинопольскаяанастасия'.repeat(3).slice(0, 80));
    const other = await createPerson(db, null);
    const buyer = await createPerson(db, 'Александраекатерининская'.repeat(4).slice(0, 80));
    const lists = await longFamily(db, author, other, buyer);
    const context = await openBrowser(browser, locale);
    await signIn(context, author);
    const page = await context.newPage();
    const main = page.getByRole('main');
    const dialog = page.getByRole('dialog');
    const at = (path: string, ready: string) => async () => {
      await page.goto(path);
      await expect(main.getByText(ready, { exact: true })).toBeVisible();
    };
    const openSheet = async () => {
      await page.goto('/account');
      await page.getByRole('button', { name: t.family.sheet.title }).click();
      await expect(dialog.getByText(t.family.sheet.privacy)).toBeVisible();
      await expect(noticesOf(page, t).getByRole('link')).toHaveCount(2);
    };
    const press = (name: string) => dialog.getByRole('button', { name, exact: true }).click();
    const copy = t.lists.importModal;
    const category = await db.category.findFirstOrThrow({ orderBy: { order: 'asc' } });
    const openImport = async () => {
      await at(`/lists/family/${lists.draft}`, t.family.list.draftHint)();
      await main.getByRole('button', { name: t.lists.listPage.importFromText }).click();
      await dialog
        .getByRole('textbox', { name: copy.textLabel })
        .fill(`${LONG_PRODUCT} 1\n${LONG_PRODUCT} 2`);
    };
    const reviewImport = async () => {
      await openImport();
      await press(copy.review);
      await expect(dialog.getByRole('listitem')).toHaveCount(2);
    };
    const screens: [string, Locator, () => Promise<void>][] = [
      ['lists', main, at('/lists/family', t.family.lists.completed)],
      ['personal', main, at('/lists', t.family.lists.personal)],
      ['draft', main, at(`/lists/family/${lists.draft}`, t.family.list.draftHint)],
      [
        'publish',
        dialog,
        async () => {
          await at(`/lists/family/${lists.draft}`, t.family.list.draftHint)();
          await main.getByRole('button', { name: t.family.list.publish }).click();
          await expect(dialog.getByRole('radio')).toHaveCount(4);
          await dialog.getByRole('radio', { name: buyer.name!, exact: true }).check();
          await shoot(page, `layout-publish-${locale}-375-text100`);
        },
      ],
      ['published', main, at(`/lists/family/${lists.published}`, t.family.list.complete)],
      ['completed', main, at(`/lists/family/${lists.completed}`, t.family.list.readOnly)],
      ['account', main, at('/account', unreadText(t, 2))],
      ['sheet', dialog, openSheet],
      [
        'journal',
        dialog,
        async () => {
          await openSheet();
          await expect(dialog.locator('li[data-entry]')).toHaveCount(30);
          await press(t.family.journal.older);
          await expect(dialog.locator('li[data-entry]')).toHaveCount(34);
          await expect(dialog.locator('li[data-entry]').nth(30)).toBeFocused();
          await expect(dialog.getByRole('heading', { name: /\d{4}/ })).toBeVisible();
          await dialog
            .locator('li[data-entry]')
            .nth(23)
            .evaluate((node) => node.scrollIntoView({ block: 'center' }));
          await shoot(page, `375-${locale}-19-journal-days`);
        },
      ],
      [
        'avatar',
        dialog,
        async () => {
          await page.goto('/account');
          await page.getByRole('button', { name: t.account.avatar.change }).click();
          await expect(dialog.getByText(t.family.avatar.visible)).toBeVisible();
        },
      ],
      [
        'invite',
        dialog,
        async () => {
          await openSheet();
          await press(t.family.sheet.invite);
          await press(t.family.invite.create);
          await expect(dialog.locator('svg[role="img"]')).toBeVisible();
        },
      ],
      [
        'leave',
        dialog,
        async () => {
          await openSheet();
          await press(t.family.sheet.leave);
          await expect(dialog.getByText(t.family.leave.keeps)).toBeVisible();
        },
      ],
      [
        'remove',
        dialog,
        async () => {
          await openSheet();
          await dialog.locator('li button').first().click();
          await expect(dialog.getByRole('button', { name: t.family.remove.submit })).toBeEnabled();
        },
      ],
      [
        'question',
        dialog,
        async () => {
          await at(`/lists/family/${lists.published}`, t.family.list.complete)();
          await main.getByRole('button', { name: t.family.list.complete, exact: true }).click();
          await expect(dialog).toBeVisible();
        },
      ],
      ['notice', main, at('/lists/family/absent', t.family.errors.notFound)],
      ['import-text', dialog, openImport],
      ['import-review', dialog, reviewImport],
      [
        'import-report',
        dialog,
        async () => {
          await reviewImport();
          provider.draft = [1, 2].map((line) => ({
            line,
            nameRu: `${LONG_PRODUCT} ${line}`,
            nameEn: `${LONG_PRODUCT} ${line}`,
            categoryName: category.nameEn,
          }));
          await press(copy.import);
          await expect(dialog.getByText(t.family.product.catalogue)).toBeVisible();
        },
      ],
      [
        'import-created',
        dialog,
        async () => {
          await reviewImport();
          await press(copy.import);
          await dialog.getByRole('button', { name: copy.createOne, exact: true }).first().click();
          await expect(dialog.getByText(copy.createdTitle)).toBeVisible();
        },
      ],
    ];
    for (const [name, scope, open] of screens) {
      if (name.startsWith('import-') !== (part === 'import')) continue;
      await page.setViewportSize(PHONE);
      await open();
      for (const width of [320, 375, 390, 430]) {
        for (const scale of [100, 200]) {
          await page.setViewportSize({ width, height: PHONE.height });
          await page.evaluate((size) => {
            document.documentElement.style.fontSize = size;
          }, `${scale}%`);
          await page.evaluate(() => document.fonts.ready);
          const label = `${name}, ${width} px, text ${scale} %`;
          expect.soft(await layoutProblems(scope), label).toEqual([]);
          // The part this file is about: large text from the first row, the other from the rows
          // without a person.
          if (name === 'journal')
            await dialog
              .locator('li[data-entry]')
              .nth(scale === 200 ? 0 : 3)
              .evaluate((node) => node.scrollIntoView({ block: 'start' }));
          if (name === 'avatar')
            await dialog.getByText(t.family.avatar.visible).scrollIntoViewIfNeeded();
          if (name === 'sheet')
            await noticesOf(page, t).evaluate((node) => node.scrollIntoView({ block: 'start' }));
          if (name === 'publish')
            await dialog
              .getByRole('radio', { checked: true })
              .evaluate((node) => node.scrollIntoView({ block: 'center' }));
          if (width !== 375 || scale === 200)
            await shoot(page, `layout-${name}-${locale}-${width}-text${scale}`, scope === main);
        }
      }
      if (part === 'import') {
        // The hardest size: the content must keep a place of its own beside the buttons.
        await page.setViewportSize({ width: 320, height: PHONE.height });
        const body = (await scope.locator('.modal-body').boundingBox())!;
        expect.soft(body.height, `${name}, 320 px, text 200 %`).toBeGreaterThan(300);
        await expectKeyboardReachesAll(page, scope);
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ''));
      await page.setViewportSize(PHONE);
      await expectKeyboardReachesAll(page, scope);
    }
    await context.close();
  });
}

test('the list is published, bought and completed by the keyboard alone', async ({
  browser,
  db,
}) => {
  const t = messagesOf('en');
  const author = await createPerson(db, 'Anna');
  const lists = await longFamily(db, author, await createPerson(db, 'Boris'));
  const context = await openBrowser(browser, 'en');
  await signIn(context, author);
  const page = await context.newPage();
  await page.goto(`/lists/family/${lists.draft}`);
  const enter = async (control: Locator) => {
    await control.focus();
    await page.keyboard.press('Enter');
  };
  await enter(page.getByRole('button', { name: t.family.list.publish }));
  const who = page.getByRole('dialog', { name: t.family.buyer.title });
  await expect(who).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(who).toHaveCount(0);
  await expect(page.getByRole('button', { name: t.family.list.publish })).toBeFocused();
  await page.keyboard.press('Enter');
  await who.getByRole('radio', { name: t.family.buyer.everyone }).focus();
  await page.keyboard.press('ArrowUp');
  await expect(who.getByRole('radio', { name: 'Boris', exact: true })).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(who.getByRole('button', { name: t.family.list.publish })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(t.family.buyer.chosen.replace('{name}', 'Boris'))).toBeVisible();
  const complete = page.getByRole('button', { name: t.family.list.complete, exact: true });
  await expect(complete).toBeVisible();
  await enter(page.locator('[data-testid="shopping-item"] button[aria-pressed="false"]').first());
  await expect(
    page.locator('[data-testid="shopping-item"] button[aria-pressed="true"]')
  ).toHaveCount(1);
  // The mark moved to another section, and the focus went with it.
  await expect(page.locator('button[aria-pressed="true"]:focus')).toHaveCount(1);
  await enter(complete);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(complete).toBeFocused();
  await enter(complete);
  await enter(dialog.getByRole('button', { name: t.family.list.complete, exact: true }));
  await expect(page.getByText(t.family.list.readOnly)).toBeVisible();
  await context.close();
});

test('of three only the chosen buyer is told, and a person who has left cannot be chosen', async ({
  browser,
  db,
}) => {
  const t = messagesOf('ru');
  const { product } = (await chooseProducts(db)).variant;
  const people = [
    await createPerson(db, 'Анна'),
    await createPerson(db, 'Борис'),
    await createPerson(db, 'Вера'),
  ];
  const [author, buyer, third] = people;
  const { id: familyId } = await db.family.create({ data: { name: 'Дом у реки' } });
  for (const [index, { id: userId }] of people.entries()) {
    await db.familyMember.create({
      data: { familyId, userId, joinedAt: new Date(Date.now() - 60_000 + index) },
    });
  }
  const draft = async (name: string) =>
    (
      await db.familyList.create({
        data: {
          familyId,
          authorId: author.id,
          name,
          items: { create: { productId: product.id, productName: product.name } },
        },
      })
    ).id;
  const [first, second] = [await draft('На ужин'), await draft('На дачу')];
  const pages = [];
  for (const person of people) {
    const context = await openBrowser(browser, 'ru');
    await signIn(context, person);
    pages.push(await context.newPage());
  }
  const [a, b, c] = pages;
  const told = async (listId: string) =>
    (
      await db.familyNotification.findMany({ where: { listId }, orderBy: { createdAt: 'asc' } })
    ).map(({ event, recipientId }) => [event, people.find(({ id }) => id === recipientId)?.name]);
  const unread = async (page: Page, count: number) => {
    await page.goto('/account');
    await expect(familyRowOf(page, t)).toHaveAccessibleName(/Участников: 3/);
    await page.waitForLoadState('networkidle');
    if (count > 0) {
      await expect(familyRowOf(page, t)).toHaveAccessibleName(new RegExp(unreadText(t, count)));
    } else {
      await expect(familyRowOf(page, t)).not.toHaveAccessibleName(/Новых уведомлений/);
    }
  };
  const who = a.getByRole('dialog', { name: t.family.buyer.title });
  const publish = who.getByRole('button', { name: t.family.list.publish });
  const openWindow = async (listId: string) => {
    await a.goto(`/lists/family/${listId}`);
    await a.getByRole('button', { name: t.family.list.publish }).click();
    await expect(who.getByRole('radio')).toHaveCount(4);
  };

  // --- For Boris: he is told, the third member only sees the list.
  await openWindow(first);
  await who.getByRole('radio', { name: 'Борис', exact: true }).check();
  await publish.click();
  await expect(a.getByText('Покупатель: Борис')).toBeVisible();
  expect(await told(first)).toEqual([['list_published', 'Борис']]);
  await unread(a, 0);
  await unread(b, 1);
  await unread(c, 0);
  await c.goto('/lists/family');
  await expect(c.getByRole('link', { name: 'На ужин' })).toContainText('Покупатель: Борис');

  // --- The third member completes it: the author and the buyer are told, once each.
  await c.goto(`/lists/family/${first}`);
  await c.locator('[data-testid="shopping-item"] button[aria-pressed="false"]').click();
  await c.getByRole('button', { name: t.family.list.complete, exact: true }).click();
  await c.getByRole('dialog').getByRole('button', { name: t.family.list.complete }).click();
  await expect(c.getByText(t.family.list.readOnly)).toBeVisible();
  const [, ...ended] = await told(first);
  expect(ended.sort()).toEqual([
    ['list_completed', 'Анна'],
    ['list_completed', 'Борис'],
  ]);
  await unread(a, 1);
  await unread(b, 2);
  await unread(c, 0);

  // --- The chosen person leaves while the window is open: nothing is published, it stays open.
  const membership = (await (await c.request.get('/api/family')).json()).family.membership;
  const leave = (data: object) =>
    c.request.post('/api/family/leave', { headers: { 'x-family-membership': membership }, data });
  const { consent } = await (await leave({})).json();
  await openWindow(second);
  await who.getByRole('radio', { name: 'Вера', exact: true }).check();
  // Right after an answer about the members, so the press comes before the next one.
  await a.waitForResponse((answer) => new URL(answer.url()).pathname === '/api/family');
  const left = await leave({ consent });
  expect(left.ok(), await left.text()).toBe(true);
  const refusal = a.waitForResponse((answer) => answer.url().endsWith(`${second}/publish`));
  await publish.click();
  expect((await (await refusal).json()).code).toBe('BUYER_NOT_FOUND');
  await expect(who.getByRole('alert')).toHaveText(t.family.errors.buyerNotFound);
  await expect(who.getByRole('radio')).toHaveCount(3);
  await expect(who.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(publish).toBeDisabled();
  await shoot(a, '375-ru-28-buyer-has-left');
  expect((await db.familyList.findUniqueOrThrow({ where: { id: second } })).publishedAt).toBeNull();
  expect(await told(second)).toEqual([]);
  await who.getByRole('radio', { name: t.family.buyer.everyone }).check();
  await publish.click();
  await expect(who).toHaveCount(0);
  await expect(a.getByText(/Покупатель/)).toHaveCount(0);
  expect(await told(second)).toEqual([['list_published', 'Борис']]);
  for (const page of pages) await page.context().close();
});

test('a removed member loses the open list at once, and the account asks before its deletion', async ({
  browser,
  db,
}) => {
  const t = messagesOf('ru');
  const author = await createPerson(db, 'Анна');
  const other = await createPerson(db, 'Борис');
  const lists = await longFamily(db, author, other);
  const authorContext = await openBrowser(browser, 'ru');
  const otherContext = await openBrowser(browser, 'ru');
  await signIn(authorContext, author);
  await signIn(otherContext, other);
  const a = await authorContext.newPage();
  const b = await otherContext.newPage();
  await b.goto(`/lists/family/${lists.published}`);
  await expect(b.getByTestId('shopping-item')).toHaveCount(7);

  await a.goto('/account');
  await a.getByRole('button', { name: t.family.sheet.title }).click();
  const dialog = a.getByRole('dialog');
  await dialog.locator('li button').click();
  await dialog.getByRole('button', { name: t.family.remove.submit }).click();
  await expect(dialog.getByText('Борис', { exact: true })).toHaveCount(0);
  await expect(dialog.locator('li[data-entry]').first()).toContainText(
    t.family.journal.own.member_removed
  );
  await expect(b.getByText(t.family.errors.notFound)).toBeVisible({ timeout: 10_000 });
  await expect(b.getByTestId('shopping-item')).toHaveCount(0);
  await b.goto('/lists');
  await expect(b.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(b.getByRole('link', { name: t.family.lists.family, exact: true })).toHaveCount(0);

  // The last member: the window names the end of the family, and only the second press deletes.
  await dialog.getByRole('button', { name: t.common.close, exact: true }).click();
  await a.getByRole('button', { name: t.account.menu.remove }).click();
  await a.locator('#deletePassword').fill(FAMILY_PASSWORD);
  await dialog.getByRole('button', { name: t.account.delete.submit }).click();
  await expect(dialog.getByText(t.family.deletion.ends)).toBeVisible();
  await shoot(a, '375-ru-14-delete-account');
  expect(await db.family.count({ where: { id: lists.familyId } })).toBe(1);
  await dialog.getByRole('button', { name: t.family.deletion.submit }).click();
  await expect(a).toHaveURL(/\/login\?deleted=true/);
  expect(await db.family.count({ where: { id: lists.familyId } })).toBe(0);
  expect(await db.user.count({ where: { id: author.id } })).toBe(0);
  await authorContext.close();
  await otherContext.close();
});

test('the switch is off: the address of a family list adds nothing to a personal one', async ({
  browser,
  db,
}) => {
  const t = messagesOf('ru');
  const author = await createPerson(db, 'Анна');
  const { published } = await longFamily(db, author, await createPerson(db, 'Борис'));
  const personal = await db.list.create({
    data: { name: 'Личный', userId: author.id, isActive: true },
  });
  const context = await openBrowser(browser, 'ru', undefined, FAMILY_OFF_ORIGIN);
  await signIn(context, author);
  const page = await context.newPage();
  const writes: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET' && /^\/api\/(family|lists)\b/.test(pathname)) {
      writes.push(pathname);
    }
  });
  const card = page.getByTestId('products-grid').getByRole('button').first();
  const refused = async () => {
    // A streamed page is for a moment in the document twice: Next keeps the part that came later in a
    // hidden element beside `main` until it takes its place.
    await expect(page.getByRole('main').getByText(t.family.errors.off)).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expect(card).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('textbox')).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('familyListId')).toBe(published);
  };

  // A fresh load of both pages, the way between them, and a reload.
  await page.goto(`/categories?listId=${personal.id}&familyListId=${published}`);
  await refused();
  await page.goto(`/categories?familyListId=${published}`);
  await refused();
  await page.getByTestId('category-link').first().click();
  await page.waitForURL(/\/products\?/);
  await refused();
  await page.reload();
  await refused();
  await page.getByRole('link', { name: t.catalog.shared.backToCategories }).click();
  await page.waitForURL(/\/categories\?/);
  await refused();
  expect(writes).toEqual([]);
  expect(await db.item.count({ where: { list: { userId: author.id } } })).toBe(0);

  // On purpose: the ordinary catalogue, and there the same presses do write to the personal list.
  await page.getByRole('main').getByRole('link', { name: t.nav.catalog, exact: true }).click();
  await expect(page.getByText(t.family.errors.off)).toHaveCount(0);
  await page.getByTestId('category-link').nth(1).click();
  await card.click();
  await page.getByRole('button', { name: t.catalog.selectionBar.add, exact: true }).click();
  await page.waitForURL(`**/lists/${personal.id}`);
  expect(writes).toEqual([`/api/lists/${personal.id}/items`]);
  expect(await db.item.count({ where: { listId: personal.id } })).toBe(1);
  await context.close();
});

test('the switch is off: no trace on the screens, 503, and the family stays', async ({
  browser,
  db,
}) => {
  const t = messagesOf('ru');
  const author = await createPerson(db, 'Анна');
  const lists = await longFamily(db, author, await createPerson(db, 'Борис'));
  const stored = () =>
    db.family.findUniqueOrThrow({
      where: { id: lists.familyId },
      include: { members: true, lists: { include: { items: true, notifications: true } } },
    });
  const before = await stored();

  const context = await openBrowser(browser, 'ru', undefined, FAMILY_OFF_ORIGIN);
  await signIn(context, author);
  const page = await context.newPage();
  const asked: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/family')) asked.push(request.url());
  });
  for (const [address, ready] of [
    ['/', 'ClickMoji'],
    ['/lists', t.lists.listsPage.title],
    ['/categories', t.catalog.categories.title],
    ['/account', t.account.menu.share],
    ['/history', ''],
  ]) {
    await page.goto(address);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('main').getByText(ready).first()).toBeAttached();
    await expect(page.getByRole('main').getByText(/семь/i)).toHaveCount(0);
  }
  for (const address of ['/family/join', '/lists/family', `/lists/family/${lists.published}`]) {
    expect((await page.goto(address))?.status(), address).toBe(404);
  }
  expect(asked).toEqual([]);
  for (const address of [
    '',
    '/lists',
    `/lists/${lists.published}`,
    '/journal',
    '/notifications',
    '/search?q=a',
  ]) {
    const answer = await context.request.get(`/api/family${address}`);
    expect([answer.status(), (await answer.json()).code], address).toEqual([503, 'FAMILY_OFF']);
  }
  expect(await stored()).toEqual(before);

  // On again: the same family, as it was.
  const on = await openBrowser(browser, 'ru');
  await signIn(on, author);
  const again = await on.newPage();
  await again.goto(`/lists/family/${lists.published}`);
  await expect(again.getByTestId('shopping-item')).toHaveCount(7);
  await again.goto('/account');
  await expect(familyRowOf(again, t)).toHaveAccessibleName(new RegExp(unreadText(t, 2)));
  await context.close();
  await on.close();
});
