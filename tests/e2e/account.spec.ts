import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import type ruAccount from '../../src/i18n/messages/ru/account.json';
import { AVATAR_KEYS } from '../../src/lib/avatars';
import { decodeQr } from '../../src/test/decode-qr';
import {
  animatedPng,
  photoFile,
  photoWithLocation,
  portraitFile,
  svgFile,
} from '../../src/test/photo-files';
import { mockAuthenticatedShopping } from './fixtures/auth';

// AGE-2111. The API is replaced; the real route and database are covered by
// src/app/api/account/profile*.test.ts. ACCOUNT_SHOTS_DIR=<absolute dir> also writes the pictures
// of every screen at 375 px and at 320 px with 200 % text.
type Locale = 'ru' | 'en' | 'es';
type Kind = 'password' | 'google' | 'admin' | 'guest';

// Node does not import the dictionaries as modules, so they are read as files.
const account = (locale: Locale) =>
  JSON.parse(
    readFileSync(path.join(process.cwd(), `src/i18n/messages/${locale}/account.json`), 'utf8')
  ) as typeof ruAccount;
const messages = { ru: account('ru'), en: account('en'), es: account('es') };

const ORIGIN = 'https://clickmoji-shop.vercel.app';
// A picture of Google: another host, so it shows how the browser asks for it.
const GOOGLE_PICTURE = 'https://lh3.example.test/a/photo=s96-c';
// The own photo is an address of this site; the server itself is replaced here.
const PHOTO = '/api/account/photo/fixture-token';
const WIDTHS = [320, 375, 390, 430];
const shots = process.env.ACCOUNT_SHOTS_DIR;

const LONG = {
  name: 'Александра-Константина Преображенская-Воскресенская Maximiliana Wolfeschlegelsteinhausen'.slice(
    0,
    80
  ),
  email: 'alexandra.konstantina.preobrazhenskaya-voskresenskaya@very-long-subdomain.example.com',
};

// The one own product of a person, so that the row of «My products» has a number to show.
const OWN_PRODUCTS = [
  {
    id: 'own-1',
    name: 'Комбуча',
    nameEn: 'Kombucha',
    nameEs: null,
    categoryId: 'drinks',
    category: { id: 'drinks', name: 'Напитки', nameEn: 'Drinks', nameEs: 'Bebidas' },
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    isCustom: false,
    hasPicture: false,
    updatedAt: '2026-12-12T12:00:00.000Z',
  },
];
/** What the row says with that number: the title, the digit, and the words for a screen reader. */
const productsRow = (locale: Locale) => {
  const { title, count } = messages[locale].products;
  return `${title}11 ${/one \{# ([^}]+)\}/.exec(count)![1]}`;
};

const accounts: Record<Kind, object> = {
  password: { hasPassword: true, hasGoogle: false },
  google: { hasPassword: false, hasGoogle: true, image: GOOGLE_PICTURE },
  admin: { hasPassword: true, hasGoogle: false, role: 'ADMIN', isOnlyAdmin: true },
  guest: {
    hasPassword: false,
    hasGoogle: false,
    isGuest: true,
    name: null,
    image: '/avatars/carrot.webp',
  },
};

const inWebKit = (page: Page) => page.context().browser()!.browserType().name() === 'webkit';
/** On macOS, Safari stops only at text fields with Tab; Option+Tab stops at every control. */
const pressTab = (page: Page) =>
  page.keyboard.press(inWebKit(page) && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');

/**
 * Playwright cannot read a Blob that WebKit sends (postDataBuffer() is null, and the server gets the
 * bytes), so the page keeps what it gives to fetch().
 */
async function keepSentBlob(page: Page) {
  await page.addInitScript(() => {
    const send = window.fetch;
    window.fetch = (input, init) => {
      const body = init?.body;
      if (!(body instanceof Blob)) return send(input, init);
      return body.arrayBuffer().then((bytes) => {
        Object.assign(window, { sentBlob: [...new Uint8Array(bytes)] });
        return send(input, init);
      });
    };
  });
  return async () =>
    Buffer.from(await page.evaluate(() => (window as unknown as { sentBlob: number[] }).sentBlob));
}

type Sent = { method: string; path: string; body: unknown };

async function openAccount(
  page: Page,
  {
    kind = 'password',
    locale = 'ru',
    query = '',
    profile = {},
  }: { kind?: Kind; locale?: Locale; query?: string; profile?: object } = {}
) {
  const sent: Sent[] = [];
  await mockAuthenticatedShopping(page);
  await page.route(GOOGLE_PICTURE, async (route) => {
    // A photo is not square, and it must not learn which page shows it.
    expect(route.request().headers().referer).toBeUndefined();
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64" fill="#7c93b5"/><circle cx="48" cy="26" r="12" fill="#fff"/><ellipse cx="48" cy="60" rx="24" ry="18" fill="#fff"/></svg>',
    });
  });
  // The picture that was sent last, or the one of a person who already has a photo.
  let photo: Buffer = await portraitFile();
  const sentBlob = await keepSentBlob(page);
  await page.route('**/api/account/photo**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      await route.fulfill({ body: photo, contentType: 'image/jpeg' });
      return;
    }
    photo = await sentBlob();
    if (!inWebKit(page)) expect(request.postDataBuffer()!.equals(photo)).toBe(true);
    sent.push({ method: request.method(), path: new URL(request.url()).pathname, body: photo });
    await route.fulfill({ json: { user: { image: `${PHOTO}-${sent.length}` } } });
  });
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: locale, domain: 'localhost', path: '/' }]);
  await page.route('**/api/auth/providers', (route) =>
    route.fulfill({ json: { google: { id: 'google', name: 'Google', type: 'oauth' } } })
  );
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({
      json: {
        user: { id: 'e2e-user', name: 'JWT name', role: 'USER', isGuest: kind === 'guest' },
        expires: '2099-01-01T00:00:00.000Z',
      },
    })
  );
  await page.route(/\/api\/account(\/password)?$/, async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      await route.fulfill({
        json: {
          user: {
            id: 'e2e-user',
            email: 'alex@example.com',
            name: 'Алексей',
            image: '/avatars/apple.webp',
            role: 'USER',
            isGuest: false,
            isOnlyAdmin: false,
            createdAt: '2026-12-12T12:00:00.000Z',
            ...accounts[kind],
            ...profile,
          },
        },
      });
      return;
    }
    const body = request.postDataJSON();
    sent.push({ method: request.method(), path: new URL(request.url()).pathname, body });
    if (request.method() === 'PATCH')
      await route.fulfill({
        json: { user: body.avatar ? { image: `/avatars/${body.avatar}.webp` } : body },
      });
    else if (request.method() === 'POST') await route.fulfill({ json: { success: true } });
    else await route.fulfill({ status: 400, json: { code: 'INCORRECT_PASSWORD' } });
  });
  await page.route('**/api/account/products', (route) =>
    route.fulfill({ json: { accountId: 'e2e-user', products: OWN_PRODUCTS } })
  );
  await page.goto(`/account${query}`);
  await expect(row(page, 'share', locale)).toBeVisible();
  // The number comes with its own read; what follows looks at the row as it stays.
  if (kind !== 'guest') await expect(row(page, 'products', locale)).toContainText('1');
  return sent;
}

type Row = 'avatar' | 'editProfile' | 'access' | 'products' | 'share' | 'remove';
// The name of the row of «My products» goes on with the number.
const rowName = (name: Row, locale: Locale) => {
  if (name === 'avatar') return messages[locale].avatar.change;
  if (name === 'products') return new RegExp(`^${messages[locale].products.title}`);
  return messages[locale].menu[name];
};
const row = (page: Page, name: Row, locale: Locale) =>
  page.getByRole('main').getByRole('button', { name: rowName(name, locale), exact: true });

async function openSheet(page: Page, name: Row, locale: Locale) {
  await row(page, name, locale).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Every avatar has its picture, in a circle that is as wide as it is high. */
async function expectPicturesLoaded(scope: Locator) {
  await expect
    .poll(() =>
      scope.locator('img').evaluateAll((images) =>
        images
          .filter((image): image is HTMLImageElement => image instanceof HTMLImageElement)
          .filter((image) => {
            const circle = image.parentElement!.getBoundingClientRect();
            return !image.naturalWidth || Math.abs(circle.width - circle.height) > 0.5;
          })
          .map((image) => image.src)
      )
    )
    .toEqual([]);
}

/** Overflow, cut text and small targets inside `scope`; an empty list is a good screen. */
async function layoutProblems(page: Page, scope: Locator) {
  await page.evaluate(() => document.fonts.ready);
  await expectPicturesLoaded(scope);
  return scope.evaluate((root) => {
    const problems: string[] = [];
    const name = (node: Element) =>
      `<${node.tagName.toLowerCase()}> ${(node.getAttribute('aria-label') ?? node.textContent ?? '').slice(0, 40)}`;
    const page = document.documentElement;
    if (page.scrollWidth > page.clientWidth) problems.push(`page is ${page.scrollWidth} px wide`);
    for (const node of [root, ...root.querySelectorAll('*')]) {
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      // Text for a screen reader only: it is one pixel on purpose.
      if (node.closest('.sr-only')) continue;
      if (box.left < -0.5 || box.right > window.innerWidth + 0.5)
        problems.push(`${name(node)} leaves the screen: ${box.left}..${box.right}`);
      if (node instanceof HTMLElement) {
        // The value of a field scrolls inside it; that is how a field works.
        const field = node instanceof HTMLInputElement;
        if (!field && node.scrollWidth > node.clientWidth + 1 && node.clientWidth)
          problems.push(`${name(node)} is wider than its box`);
        const scrolls = /auto|scroll/.test(getComputedStyle(node).overflowY);
        const clips = getComputedStyle(node).overflowY === 'hidden';
        if (!field && clips && !scrolls && node.scrollHeight > node.clientHeight + 1)
          problems.push(`${name(node)} is cut off at the bottom`);
      }
      if (node.matches('button, a, input') && (box.width < 44 || box.height < 44))
        problems.push(`${name(node)} is ${box.width}x${box.height}`);
    }
    return problems;
  });
}

/** Presses Tab through `scope` and expects to stand on every control, visible and not covered. */
async function expectKeyboardReachesAll(page: Page, scope: Locator) {
  // Tab stops once at a group of radio buttons: at the chosen one, or at the first.
  const controls = scope.locator(
    'button:enabled, a[href], input:enabled:not([type=radio], [hidden]), input[type=radio]:checked, fieldset:not(:has(:checked)) div:first-child > input[type=radio]'
  );
  const total = await controls.count();
  await controls.first().focus();
  for (let index = 0; index < total; index += 1) {
    const control = controls.nth(index);
    await expect(control).toBeFocused();
    // WebKit scrolls to the focus a moment later.
    await expect
      .poll(
        () =>
          control.evaluate((node) => {
            const box = node.getBoundingClientRect();
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            return node === hit || node.contains(hit);
          }),
        { message: `control ${index} is on the screen when it has the focus`, timeout: 2000 }
      )
      .toBe(true);
    if (index < total - 1) await pressTab(page);
  }
}

/** The avatar keeps its size, and the name stands right of it however long it is. */
async function expectNameBeside(main: Locator) {
  const avatar = (await main.locator('img').boundingBox())!;
  expect([avatar.width, avatar.height]).toEqual([68, 68]);
  const name = (await main.locator('h1 + div p').first().boundingBox())!;
  expect(name.x).toBeGreaterThan(avatar.x + avatar.width);
  expect(name.y).toBeLessThan(avatar.y + avatar.height);
  expect(avatar.y - name.y).toBeLessThan(1);
}

async function shoot(page: Page, name: string) {
  if (!shots) return;
  await expectPicturesLoaded(page.locator('body'));
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`), animations: 'disabled' });
}

const chooseFile = async (scope: Locator, buffer: Buffer, name = 'photo.jpg') =>
  scope.getByTestId('avatar-file').setInputFiles({ name, mimeType: 'image/jpeg', buffer });
const preview = (scope: Locator) => scope.getByTestId('avatar-preview').locator('img');
/** The browser decodes and encodes the picture first; a busy machine needs more than 5 s for it. */
const expectChosenPhoto = (scope: Locator) =>
  expect(preview(scope)).toHaveAttribute('src', /^blob:/, { timeout: 15_000 });

test.use({ serviceWorkers: 'block', hasTouch: true });

test.describe('AGE-2111 account: layout', () => {
  for (const locale of ['ru', 'en', 'es'] as const) {
    for (const width of WIDTHS) {
      for (const scale of [100, 200]) {
        test(`${locale}, ${width} px, text ${scale} % @smoke`, async ({ page }) => {
          test.setTimeout(90_000);
          await page.setViewportSize({ width, height: 700 });
          const sheets: Record<Kind, Row[]> = {
            password: ['avatar', 'editProfile', 'access', 'products', 'share', 'remove'],
            google: ['avatar', 'access', 'remove'],
            admin: [],
            guest: ['share'],
          };
          for (const kind of ['password', 'google', 'admin', 'guest'] as const) {
            const profile = kind === 'guest' ? {} : LONG;
            await openAccount(page, { kind, locale, profile, query: '?google=email-mismatch' });
            // The size a person sets in the browser: every `rem` of the page follows it.
            await page.addStyleTag({ content: `html { font-size: ${scale}% }` });
            const main = page.getByRole('main');
            const largest = scale === 200 && width === 320;
            if (largest) await shoot(page, `text200-${kind}-${locale}`);
            expect(await layoutProblems(page, main), `${kind}: main screen`).toEqual([]);
            await expectNameBeside(main);
            await expectKeyboardReachesAll(page, main);
            for (const name of sheets[kind]) {
              const dialog = await openSheet(page, name, locale);
              if (name === 'editProfile') {
                const size = await dialog.locator('img').boundingBox();
                expect([size?.width, size?.height]).toEqual([44, 44]);
              }
              if (name === 'share') {
                await page.evaluate(() =>
                  Object.defineProperty(navigator, 'clipboard', { value: undefined })
                );
                await dialog.getByRole('button', { name: messages[locale].share.copy }).click();
                await expect(dialog.getByTestId('share-address')).toHaveText(ORIGIN);
              }
              if (name === 'access' && kind === 'password') {
                await dialog
                  .getByRole('button', { name: messages[locale].password.submit })
                  .click();
                await expect(dialog.getByRole('alert')).toBeVisible();
              }
              if (largest) await shoot(page, `text200-${kind}-${name}-${locale}`);
              expect(await layoutProblems(page, dialog), `${kind}: ${name}`).toEqual([]);
              await expectKeyboardReachesAll(page, dialog);
              if (name === 'avatar' && kind === 'password') {
                const button = messages[locale].avatar.choosePhoto;
                const atPhotoButton = () =>
                  dialog
                    .getByRole('button', { name: button })
                    .evaluate((node) => node.scrollIntoView({ block: 'end' }));
                await atPhotoButton();
                await chooseFile(dialog, await photoFile({ width: 600, height: 400 }));
                await expectChosenPhoto(dialog);
                await expect(preview(dialog)).toBeInViewport({ ratio: 0.99 });
                expect(await layoutProblems(page, dialog), 'preview of a photo').toEqual([]);
                await expectKeyboardReachesAll(page, dialog);
                await atPhotoButton();
                await chooseFile(dialog, Buffer.from('text'));
                await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
                if (largest) await shoot(page, `text200-photo-error-${locale}`);
                expect(await layoutProblems(page, dialog), 'error of a photo').toEqual([]);
                await expectKeyboardReachesAll(page, dialog);
              }
              await page.keyboard.press('Escape');
              await expect(dialog).toHaveCount(0);
              await expect(row(page, name, locale)).toBeFocused();
            }
          }
        });
      }
    }
  }
});

test.describe('AGE-2111 account: behaviour at 375 px', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  for (const locale of ['ru', 'en', 'es'] as const) {
    test(`each kind of account has its own rows in ${locale} @smoke`, async ({ page }) => {
      const menu = messages[locale].menu;
      const products = productsRow(locale);
      const rows: Record<Kind, string[]> = {
        password: [menu.editProfile, menu.access, products, menu.share, menu.remove],
        google: [menu.editProfile, menu.access, products, menu.share, menu.remove],
        admin: [menu.editProfile, menu.access, products, menu.share],
        guest: [menu.share],
      };
      await page.addInitScript(() =>
        Object.defineProperty(navigator, 'share', { value: async () => undefined })
      );
      for (const kind of ['password', 'google', 'admin', 'guest'] as const) {
        await openAccount(page, { kind, locale });
        const main = page.getByRole('main');
        // The button of the avatar has no text; a guest has only the picture.
        await expect(main.getByRole('button')).toHaveText(
          kind === 'guest' ? rows[kind] : ['', ...rows[kind]]
        );
        await expect(main.locator('img')).toHaveCount(1);
        await expect(main.getByRole('textbox')).toHaveCount(0);
        await expect(main.getByText(messages[locale].delete.onlyAdmin)).toHaveCount(
          kind === 'admin' ? 1 : 0
        );
        await shoot(page, `${kind === 'password' ? 'main' : kind}-${locale}`);
        if (kind === 'password') {
          for (const name of [
            'avatar',
            'editProfile',
            'access',
            'products',
            'share',
            'remove',
          ] as const) {
            await openSheet(page, name, locale);
            await shoot(page, `${name}-${locale}`);
            await page.keyboard.press('Escape');
          }
        }
        if (kind === 'google') {
          for (const name of ['avatar', 'access', 'remove'] as const) {
            await openSheet(page, name, locale);
            await shoot(page, `google-${name}-${locale}`);
            await page.keyboard.press('Escape');
          }
        }
      }
    });
  }

  test('a closed deletion sheet sends nothing and forgets the text @smoke', async ({ page }) => {
    const sent = await openAccount(page);
    const closings: ((dialog: Locator) => Promise<void>)[] = [
      (dialog) => dialog.getByRole('button', { name: 'Закрыть', exact: true }).click(),
      (dialog) => dialog.getByRole('button', { name: 'Отмена', exact: true }).click(),
      () => page.keyboard.press('Escape'),
      () => page.touchscreen.tap(180, 40),
    ];
    for (const close of closings) {
      const dialog = await openSheet(page, 'remove', 'ru');
      const field = dialog.getByLabel('Текущий пароль', { exact: true });
      await expect(field).toHaveValue('');
      await field.fill('Fixture-password-1');
      await close(dialog);
      await expect(dialog).toHaveCount(0);
      await expect(row(page, 'remove', 'ru')).toBeFocused();
    }
    await openSheet(page, 'remove', 'ru');
    await expect(page.locator('#deletePassword')).toHaveValue('');
    expect(sent).toEqual([]);
  });

  for (const from of ['avatar', 'editProfile'] as const) {
    test(`a choice opened by ${from} is saved only by its button @smoke`, async ({ page }) => {
      const sent = await openAccount(page);
      const { avatar } = messages.ru;
      const picture = (scope: Locator) => scope.locator('img').first();
      const dialog = page.getByRole('dialog');
      const chooser = page.getByRole('dialog', { name: avatar.title });
      // In the sheet of the profile the choice gives the place and the focus back to the form.
      const opener =
        from === 'avatar'
          ? row(page, 'avatar', 'ru')
          : dialog.getByRole('button', { name: avatar.change });
      if (from === 'editProfile') await openSheet(page, 'editProfile', 'ru');

      const closings = [
        () => chooser.getByRole('button', { name: 'Закрыть', exact: true }).click(),
        () => chooser.getByRole('button', { name: 'Отмена', exact: true }).click(),
        () => page.keyboard.press('Escape'),
        () => page.touchscreen.tap(180, 20),
      ];
      const onPage = page.locator('main img');
      for (const close of closings) {
        await opener.click();
        await expect(chooser.getByRole('radio', { name: avatar.names.apple })).toBeChecked();
        await chooser.getByRole('radio', { name: avatar.names.toast }).tap();
        await expect(picture(chooser)).toHaveAttribute('src', /toast/);
        await close();
        await expect(chooser).toHaveCount(0);
        await expect(opener).toBeFocused();
        await expect(onPage).toHaveAttribute('src', /apple/);
      }
      expect(sent).toEqual([]);

      // The keyboard alone: Tab to the group, an arrow to the next character, Tab to the button.
      await page.keyboard.press('Enter');
      await expect(chooser.getByRole('button', { name: 'Закрыть', exact: true })).toBeFocused();
      await pressTab(page);
      await expect(chooser.getByRole('radio', { name: avatar.names.apple })).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect(chooser.getByRole('radio', { name: avatar.names.cheese })).toBeChecked();
      await pressTab(page);
      await expect(chooser.getByRole('button', { name: avatar.choosePhoto })).toBeFocused();
      await pressTab(page);
      await page.keyboard.press('Enter');
      await expect(chooser).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expect(onPage).toHaveAttribute('src', /cheese/);
      expect(sent).toEqual([{ method: 'PATCH', path: '/api/account', body: { avatar: 'cheese' } }]);
    });
  }

  for (const locale of ['ru', 'en', 'es'] as const) {
    test(`an own photo is chosen, refused, saved and kept in ${locale} @smoke`, async ({
      page,
    }) => {
      const { avatar } = messages[locale];
      const sent = await openAccount(page, { locale });
      const onPage = page.locator('main img');
      let dialog = await openSheet(page, 'avatar', locale);
      await expect(dialog.getByRole('button', { name: avatar.choosePhoto })).toBeVisible();

      const file = await portraitFile();
      await chooseFile(dialog, file);
      await expectChosenPhoto(dialog);
      await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
      await expectPicturesLoaded(dialog);
      await shoot(page, `photo-preview-${locale}`);

      const chosen = await preview(dialog).getAttribute('src');
      for (const [issue, bytes] of [
        ['PHOTO_TYPE', svgFile()],
        ['PHOTO_ANIMATED', await animatedPng()],
        ['PHOTO_FILE_TOO_LARGE', Buffer.alloc(10 * 1024 * 1024 + 1)],
        ['PHOTO_UNREADABLE', Buffer.from('\xff\xd8\xff text', 'latin1')],
      ] as const) {
        await chooseFile(dialog, bytes);
        await expect(dialog.getByRole('alert')).toHaveText(avatar.photoIssue[issue]);
        await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
        await expect(preview(dialog)).toHaveAttribute('src', chosen!);
      }
      await shoot(page, `photo-error-${locale}`);
      expect(sent).toEqual([]);

      await dialog.getByRole('button', { name: messages[locale].avatar.choosePhoto }).focus();
      await chooseFile(dialog, file);
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      await dialog.locator('button[type=submit]').click();
      await expect(dialog).toHaveCount(0);
      await expect(onPage).toHaveAttribute('src', new RegExp(PHOTO));
      await expect(page.getByText(avatar.saved)).toBeVisible();
      expect(sent.map(({ method, path }) => [method, path])).toEqual([
        ['PUT', '/api/account/photo'],
      ]);
      await shoot(page, `photo-main-${locale}`);

      // A person who comes back with a stored photo.
      await openAccount(page, { locale, profile: { image: PHOTO } });
      await expect(onPage).toHaveAttribute('src', new RegExp(`${PHOTO}$`));
      dialog = await openSheet(page, 'avatar', locale);
      await expect(preview(dialog)).toHaveAttribute('src', new RegExp(`${PHOTO}$`));
      await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
      await expect(dialog.locator('button[type=submit]')).toBeDisabled();
      await shoot(page, `photo-current-${locale}`);
    });
  }

  test('the button opens the choice of a file, and a photo that is not saved is forgotten @smoke', async ({
    page,
  }) => {
    const { avatar } = messages.ru;
    const sent = await openAccount(page);
    // In place before the click: the browser holds back its own window only for a listener.
    page.on('filechooser', () => {});
    const closings: ((dialog: Locator) => Promise<void>)[] = [
      (dialog) => dialog.getByRole('button', { name: 'Отмена', exact: true }).click(),
      (dialog) => dialog.getByRole('button', { name: 'Закрыть', exact: true }).click(),
      () => page.keyboard.press('Escape'),
    ];
    for (const close of closings) {
      const dialog = await openSheet(page, 'avatar', 'ru');
      await expect(preview(dialog)).toHaveAttribute('src', /apple/);
      const opened = page.waitForEvent('filechooser');
      await dialog.getByRole('button', { name: avatar.choosePhoto }).click();
      const chooser = await opened;
      expect(chooser.isMultiple()).toBe(false);
      await chooser.setFiles({
        name: 'photo.jpg',
        mimeType: 'image/jpeg',
        buffer: await portraitFile(),
      });
      await expectChosenPhoto(dialog);
      await close(dialog);
      await expect(dialog).toHaveCount(0);
      await expect(row(page, 'avatar', 'ru')).toBeFocused();
      await expect(page.locator('main img')).toHaveAttribute('src', /apple/);
    }
    expect(sent).toEqual([]);
  });

  test('a photo leaves the device as an upright square without its location @smoke', async ({
    page,
  }) => {
    const sent = await openAccount(page);
    // 900 × 300 as stored by the camera, green in the middle; the mark says «turn by 90°».
    const middle = await photoFile({ width: 300, height: 150, format: 'png', colour: '#10c010' });
    const rest = await photoFile({ width: 300, height: 150, format: 'png', colour: '#1010c0' });
    const turned = await sharp(
      await photoFile({ width: 900, height: 300, format: 'png', colour: '#c01010' })
    )
      .composite([
        { input: middle, left: 300, top: 0 },
        { input: rest, left: 300, top: 150 },
      ])
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 95 })
      .toBuffer();
    for (const file of [await photoWithLocation(), turned]) {
      const dialog = await openSheet(page, 'avatar', 'ru');
      await chooseFile(dialog, file);
      await expectChosenPhoto(dialog);
      await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const body = sent.at(-1)!.body as Buffer;
      expect(body.includes('Fixture camera')).toBe(false);
      const { width, height, exif, orientation } = await sharp(body).metadata();
      expect(width).toBe(height);
      expect(exif?.includes('GPS') ?? false).toBe(false);
      expect(orientation ?? 1).toBe(1);
    }
    const { data, info } = await sharp(sent.at(-1)!.body as Buffer)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([300, 300]);
    const strongest = (x: number, y: number) => {
      const pixel = [...data.subarray((y * info.width + x) * 3).subarray(0, 3)];
      return ['red', 'green', 'blue'][pixel.indexOf(Math.max(...pixel))];
    };
    // Turned to the right: the upper half of the middle is now its right half.
    expect([strongest(250, 20), strongest(250, 280)]).toEqual(['green', 'green']);
    expect([strongest(50, 20), strongest(50, 280)]).toEqual(['blue', 'blue']);
  });

  test('pictures come without the optimizer, a broken one becomes a character @smoke', async ({
    page,
  }) => {
    const asked: string[] = [];
    page.on('request', (request) => asked.push(request.url()));
    await openAccount(page, { kind: 'google' });
    const avatar = page.locator('main img');
    await expect(avatar).toHaveAttribute('src', GOOGLE_PICTURE);
    const dialog = await openSheet(page, 'avatar', 'ru');
    await expect(dialog.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    await expectPicturesLoaded(dialog);
    const served = asked.map((url) => new URL(url).pathname);
    expect(served.filter((name) => name.startsWith('/_next/image'))).toEqual([]);
    for (const key of AVATAR_KEYS) expect(served).toContain(`/avatars/${key}.webp`);

    await page.unroute(GOOGLE_PICTURE);
    await page.route(GOOGLE_PICTURE, (route) => route.fulfill({ status: 404 }));
    await page.reload();
    await expect(avatar).toHaveAttribute('src', /^\/avatars\/[a-z]+\.webp$/);
    await expectPicturesLoaded(page.getByRole('main'));
  });

  test('a saved name and a refusal of Google follow the language switch @smoke', async ({
    page,
  }) => {
    const sent = await openAccount(page, { query: '?google=conflict' });
    const main = page.getByRole('main');
    await expect(main.getByRole('alert')).toHaveText(messages.ru.google.conflict);
    const dialog = await openSheet(page, 'editProfile', 'ru');
    await dialog.getByLabel('Имя', { exact: true }).fill('  Мария ');
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(main.getByText('Мария', { exact: true })).toBeVisible();
    expect(sent).toEqual([{ method: 'PATCH', path: '/api/account', body: { name: 'Мария' } }]);

    await page.locator('header').getByRole('button', { name: 'es', exact: true }).click();
    await expect(main.getByRole('alert')).toHaveText(messages.es.google.conflict);
    await expect(main.getByText(messages.es.edit.saved)).toBeVisible();
    await expect(main.getByText('Мария', { exact: true })).toBeVisible();
  });

  test('the address is canonical in the code, the menu and the copy, also offline @smoke', async ({
    page,
    context,
  }) => {
    await page.addInitScript(() => {
      const given: unknown[] = [];
      Object.assign(window, { given });
      Object.defineProperty(navigator, 'share', {
        value: async (data: unknown) => given.push(data),
      });
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => given.push(text) },
      });
    });
    await openAccount(page, { query: '?listId=secret-list&google=failed#part' });
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', ORIGIN);
    await context.setOffline(true);
    const asked: string[] = [];
    page.on('request', (request) => asked.push(request.url()));

    const dialog = await openSheet(page, 'share', 'ru');
    expect(await decodeQr(await dialog.getByRole('img').screenshot())).toBe(ORIGIN);
    // The whole screen, as another phone sees it.
    expect(await decodeQr(await page.screenshot())).toBe(ORIGIN);
    await dialog.getByRole('button', { name: 'Поделиться ссылкой' }).click();
    await dialog.getByRole('button', { name: 'Скопировать ссылку' }).click();
    await expect(dialog.getByText('Ссылка скопирована.')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { given: unknown }).given)).toEqual([
      { title: 'ClickMoji', url: ORIGIN },
      ORIGIN,
    ]);
    // Next.js itself tries to preload the links of the page; nothing else may ask for anything.
    const ours = new URL(page.url()).origin;
    expect(
      asked.filter((url) => new URL(url).origin !== ours || /\/api\/|image/.test(url))
    ).toEqual([]);
  });
});
