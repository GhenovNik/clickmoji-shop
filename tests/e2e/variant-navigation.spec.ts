import { expect, test, type BrowserContext } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  E2E_LIST_ID,
  e2eCategory,
  e2eMilkProduct,
  mockAuthenticatedShopping,
} from './fixtures/auth';

test('mobile variant selection adds to the list without visiting history @smoke', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const proxyRequests: string[] = [];
  const proxy = createServer((request, response) => {
    proxyRequests.push(request.url ?? '');
    response.writeHead(403).end();
  });
  proxy.on('connect', (request, socket) => {
    proxyRequests.push(request.url ?? '');
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const port = (proxy.address() as AddressInfo).port;
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({
      baseURL,
      locale: 'ru-RU',
      hasTouch: true,
      viewport: { width: 375, height: 812 },
      serviceWorkers: 'block',
      proxy: { server: `http://127.0.0.1:${port}`, bypass: '<-loopback>,localhost,127.0.0.1' },
    });
    const page = await context.newPage();
    const visits: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) visits.push(new URL(frame.url()).pathname);
    });
    const blocked: string[] = [];
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.fallback();
      blocked.push(url.href);
      return route.abort();
    });
    // A redirected navigation bypasses Playwright's route handler; the local proxy must deny it.
    await page.route('**/redirect-probe', (route) =>
      route.fulfill({ status: 302, headers: { location: 'http://outside.invalid/redirect-probe' } })
    );
    await page.goto('/redirect-probe').catch(() => null);
    expect(proxyRequests).toContain('http://outside.invalid/redirect-probe');
    await page.route('**/link-local-probe', (route) =>
      route.fulfill({ status: 302, headers: { location: 'http://169.254.0.0/probe' } })
    );
    await page.goto('/link-local-probe', { timeout: 3000 }).catch(() => null);
    expect(proxyRequests).toContain('http://169.254.0.0/probe');
    const popup = await context.newPage();
    await popup.goto('http://outside.invalid/popup').catch(() => null);
    expect(blocked).toContain('http://outside.invalid/popup');
    expect(proxyRequests).not.toContain('http://outside.invalid/popup');
    await popup.close();
    expect(context.serviceWorkers()).toHaveLength(0);
    await mockAuthenticatedShopping(page);
    const variant = {
      id: 'e2e-honeycrisp',
      name: 'Яблоко Ханикрисп',
      nameEn: 'Honeycrisp',
    };
    const apple = {
      ...e2eMilkProduct,
      id: 'e2e-apple',
      name: 'Яблоко',
      nameEn: 'Apple',
      variants: [variant],
    };
    let added = false;
    const payloads: unknown[] = [];
    await page.route('**/api/products?**', (route) => route.fulfill({ json: [apple] }));
    await page.route(`**/api/lists/${E2E_LIST_ID}**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === `/api/lists/${E2E_LIST_ID}/items` && route.request().method() === 'POST') {
        payloads.push(route.request().postDataJSON());
        added = true;
        await route.fulfill({
          json: {
            createdItems: [{ id: 'apple-item', productId: apple.id }],
            message: 'Добавлено 1 товаров.',
          },
        });
      } else if (path === `/api/lists/${E2E_LIST_ID}`) {
        await route.fulfill({
          json: {
            id: E2E_LIST_ID,
            name: 'E2E список',
            items: added
              ? [{ id: 'apple-item', isPurchased: false, note: null, product: apple, variant }]
              : [],
          },
        });
      } else {
        await route.fallback();
      }
    });
    await page.goto(`/categories?listId=${E2E_LIST_ID}`);
    await page.getByTestId('category-link').filter({ hasText: e2eCategory.name }).tap();
    const card = page.getByTestId('product-card').filter({ hasText: 'Яблоко' });
    await card
      .locator('..')
      .getByRole('button', { name: /Варианты/ })
      .tap();
    await page.getByTestId('variant-card').filter({ hasText: variant.name }).tap();
    await page.getByRole('button', { name: 'Добавить', exact: true }).tap();
    await expect(page).toHaveURL(new RegExp(`/lists/${E2E_LIST_ID}$`));
    await expect(page.locator('main').getByText(variant.name, { exact: true })).toBeVisible();
    expect(payloads).toEqual([{ items: [{ productId: apple.id, variantId: variant.id }] }]);
    expect(visits).not.toContain('/history');
  } finally {
    try {
      await context?.close();
    } finally {
      await new Promise<void>((resolve, reject) =>
        proxy.close((error) => (error ? reject(error) : resolve()))
      );
    }
  }
});

test('a card changes to the picture of the picked variant without a gap or a jump @smoke', async ({
  page,
}) => {
  await mockAuthenticatedShopping(page);
  const picture = (name: string) => `https://3kv5vvupx6.ufs.sh/f/${name}.webp`;
  const variant = {
    id: 'e2e-green',
    name: 'Зелёное',
    nameEn: 'Green',
    imageUrl: picture('green'),
  };
  const apple = { ...e2eMilkProduct, name: 'Яблоко', imageUrl: picture('red') };
  await page.route('**/api/products?**', (route) =>
    route.fulfill({ json: [{ ...apple, variants: [variant] }] })
  );
  // The card asks for a larger picture than the menu, so its own request is the one to hold back.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let holding = false;
  await page.route('**/_next/image?*', async (route) => {
    const url = new URL(route.request().url()).searchParams.get('url') ?? '';
    if (holding && url === picture('green')) await held;
    const fill = url === picture('green') ? '#0a0' : '#c00';
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${fill}"/></svg>`,
    });
  });
  await page.goto(`/categories/${e2eCategory.id}/products?listId=${E2E_LIST_ID}`);

  const card = page.getByTestId('product-card');
  const seen = () =>
    card.locator('img').evaluateAll((images) =>
      (images as HTMLImageElement[])
        .filter((image) => getComputedStyle(image).opacity !== '0' && image.naturalWidth > 0)
        .map((image) => ({
          url: new URL(image.src).searchParams.get('url'),
          // Relative to the card, which grows and shrinks with the selection.
          left: image.offsetLeft,
          top: image.offsetTop,
          width: image.offsetWidth,
          height: image.offsetHeight,
        }))
    );
  await expect.poll(async () => (await seen()).map(({ url }) => url)).toEqual([picture('red')]);
  const [red] = await seen();

  await page.getByRole('button', { name: 'Варианты · 1' }).click();
  await expect(page.getByTestId('variant-card')).toBeVisible();
  holding = true;
  await page.getByTestId('variant-card').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(card.locator('img')).toHaveCount(2);
  expect(await seen()).toEqual([red]);

  release();
  await expect.poll(seen).toEqual([{ ...red, url: picture('green') }]);
  await expect(card.locator('img')).toHaveCount(1);

  await card.click();
  await expect.poll(seen).toEqual([red]);
});
