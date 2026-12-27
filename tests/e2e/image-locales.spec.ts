import { withCleanup } from '../../src/test/disposable-cleanup';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { expect, test, type Page, type Route } from '@playwright/test';
import ts from 'typescript';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import type { ProductPicture } from '../../src/lib/product-image';
import { mockModalAdmin } from './fixtures/modal-footer';
import {
  MODAL_FOOTER_DB_ENV,
  requireModalFooterDatabaseUrl,
} from './fixtures/modal-footer-db-config';

const categoryId = 'age1667-browser';
const group = 'batch-1667#5';
const pictureUrl = (label: string) => `https://utfs.io/f/age1667-browser-${label}.webp`;
const primary = pictureUrl('primary');
const english = pictureUrl('english');
const spanish = pictureUrl('spanish');
const almond = pictureUrl('almond');
const oldMark = pictureUrl('stale');
const newMark = pictureUrl('mark');
const brokenPreview = pictureUrl('broken-preview');
const label = pictureUrl('neutral');
const legacy = pictureUrl('legacy');
const ungroupedUpload = pictureUrl('ungrouped-upload');
const script = 'scripts/image-locale-cells.ts';
const entry = 'node_modules/tsx/dist/cli.mjs';

const products = [
  {
    id: 'age1667-translated',
    name: 'Кефир',
    nameEn: 'Kefir',
    imageUrl: primary,
    imageTextLocale: 'ru',
    localizedImages: { en: english },
  },
  {
    id: 'age1667-almond',
    name: 'Миндальное молоко',
    nameEn: 'Almond milk',
    imageUrl: almond,
    imageTextLocale: 'en',
  },
  {
    id: 'age1667-mark',
    name: 'Кофе молотый',
    nameEn: 'Ground coffee',
    imageUrl: oldMark,
    imageTextLocale: null,
  },
  {
    id: 'age1667-neutral',
    name: 'Авокадо',
    nameEn: 'Avocado',
    imageUrl: label,
    imageTextLocale: 'none',
  },
  {
    id: 'age1667-legacy',
    name: 'Арбуз',
    nameEn: 'Watermelon',
    imageUrl: legacy,
    imageTextLocale: 'ru',
  },
  { id: 'age1667-no-image', name: 'Чай', nameEn: 'Tea', imageUrl: null, imageTextLocale: null },
];

async function downloadReport(page: Page) {
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать отчёт (JSON)' }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe('image-locale-report.json');
  return JSON.parse(await readFile((await file.path())!, 'utf8'));
}

async function installBrowserSelector(page: Page) {
  // Check the selector on every row, independently of the current interface language.
  for (const name of ['product-image', 'image-languages']) {
    const source = await readFile(`src/lib/${name}.ts`, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    await page.route(`**/age1667-browser/${name}`, (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: outputText,
      })
    );
  }
}

async function expectSpanishPictures(page: Page, translatedUrl: string) {
  const pictures = await page.evaluate(
    async ({ path, categoryId }) => {
      const { productImageUrl } = (await import(
        path
      )) as typeof import('../../src/lib/product-image');
      const rows: Array<ProductPicture & { id: string }> = await (
        await fetch(`/api/products?categoryId=${categoryId}`)
      ).json();
      return rows.map((row) => [row.id, productImageUrl(row, 'es')]);
    },
    { path: '/age1667-browser/product-image', categoryId }
  );
  expect(Object.fromEntries(pictures)).toEqual({
    'age1667-translated': translatedUrl,
    'age1667-almond': almond,
    'age1667-mark': newMark,
    'age1667-neutral': label,
    'age1667-legacy': legacy,
    'age1667-no-image': null,
  });
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
}

test('@smoke AC-12: Spanish publication changes only the ES product card', async ({ page }) => {
  const url = requireModalFooterDatabaseUrl(process.env[MODAL_FOOTER_DB_ENV]);
  const db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  const id = 'age1465-card';
  const groupKey = 'text-301#2';
  const [ru, en, es] = ['ru', 'en', 'es'].map(
    (lang) => `https://3kv5vvupx6.ufs.sh/f/${id}-${lang}.webp`
  );
  await withCleanup(
    async () => {
      await db.category.create({ data: { id, name: id, nameEn: id, emoji: '🥛', order: 1465 } });
      await db.product.create({
        data: {
          id,
          categoryId: id,
          name: 'Кефир',
          nameEn: 'Kefir',
          nameEs: 'Kéfir',
          emoji: '🥛',
          isGlobal: true,
          isCustom: true,
          imageUrl: ru,
          imageTextLocale: 'ru',
          localizedImages: { en },
        },
      });
      await db.emojiLibraryItem.create({
        data: {
          imageUrl: ru,
          source: 'batch',
          sourceRef: groupKey,
          groupKey,
          locale: 'ru',
          name: id,
        },
      });
      await mockModalAdmin(page);
      await page.unroute('**/api/**');
      await page.route('https://**/*', (route) => route.abort());
      await page.route('**/_next/image?*', (route) =>
        route.fulfill({ path: 'public/icon.svg', contentType: 'image/svg+xml' })
      );
      const card = page.getByTestId('product-card').getByRole('img');
      const check = async (lang: string, expected: string) => {
        await page.getByRole('button', { name: lang, exact: true }).click();
        await expect(page.locator('html')).toHaveAttribute('lang', lang);
        await expect(card).toHaveAttribute('src', new RegExp(encodeURIComponent(expected)));
        await card.evaluate((image: HTMLImageElement) => image.decode());
      };
      await page.goto(`/categories/${id}/products`);
      await check('es', en);
      const publisher = '../../scripts/emoji-es-publish';
      const { writeCells } = await import(publisher);
      expect((await writeCells(db, [{ key: 'text-301:2', imageUrl: es }], 0)).errors).toEqual([]);
      await page.reload();
      await check('es', es);
      await check('ru', ru);
      await check('en', en);
    },
    {
      category: () => db.category.deleteMany({ where: { id } }),
      images: () => db.emojiLibraryItem.deleteMany({ where: { imageUrl: { in: [ru, es] } } }),
      client: () => db.$disconnect(),
    }
  );
});

test('admin report, real cell import and shopper image languages on loopback fixtures', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const url = requireModalFooterDatabaseUrl(process.env[MODAL_FOOTER_DB_ENV]);
  const db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  const directory = await mkdtemp(join(tmpdir(), 'age1667-browser-'));
  const path = join(directory, 'cell.json');
  const categories: string[] = [];
  const images: string[] = [];
  const scenario = async () => {
    const category = await db.category.create({
      data: {
        id: categoryId,
        name: 'Фикстура Я4/Я5',
        nameEn: 'Ya4/Ya5 fixture',
        emoji: '🥛',
        order: 166705,
      },
    });
    categories.push(category.id);
    await db.product.createMany({
      data: products.map((row) => ({
        ...row,
        categoryId,
        emoji: row.id === 'age1667-mark' ? '☕' : '🥛',
        isCustom: !!row.imageUrl,
      })),
    });
    const created = await db.emojiLibraryItem.createManyAndReturn({
      select: { id: true },
      data: [
        {
          imageUrl: primary,
          source: 'batch',
          sourceRef: group,
          groupKey: group,
          locale: 'ru',
          name: 'Кефир',
        },
        {
          imageUrl: english,
          source: 'batch',
          sourceRef: `${group}:en`,
          groupKey: group,
          locale: 'en',
          name: 'Кефир',
        },
        { imageUrl: ungroupedUpload, source: 'upload', name: 'Загрузка без группы' },
      ],
    });
    images.push(...created.map(({ id }) => id));
    await db.productVariant.create({
      data: {
        id: 'age1667-browser-variant',
        productId: products[0]!.id,
        name: 'Бутылка',
        nameEn: 'Bottle',
        emoji: '🥛',
        imageUrl: primary,
        imageTextLocale: 'ru',
        localizedImages: { en: english },
      },
    });

    const shopper = await browser.newContext({ baseURL, locale: 'ru-RU' });
    try {
      const publicPage = await shopper.newPage();
      await publicPage.goto('/admin/image-locales');
      await expect(publicPage).toHaveURL(/\/login$/);
    } finally {
      await shopper.close();
    }

    await mockModalAdmin(page);
    await page.unroute('**/api/**');
    // Browser requests use synthetic bytes. No UploadThing object is read or written.
    await page.route('https://**/*', (route) => route.abort());
    const imageMock = (route: Route) =>
      route.fulfill({ path: 'public/icon.svg', contentType: 'image/svg+xml' });
    await page.route('https://utfs.io/f/age1667-browser-*', imageMock);
    await page.route('**/_next/image?*', imageMock);
    await page.goto('/admin');
    await page.getByRole('link', { name: 'Языки картинок каталога' }).click();

    const before = await downloadReport(page);
    const reasons: Record<string, string> = {
      'Чужой текст': 'foreign-text',
      'Нет картинки': 'missing-image',
      'Не размечено': 'unlabelled',
    };
    const readQueue = async () => {
      const queue = page.getByRole('region', { name: 'Очередь по языкам' });
      const rows = (await queue.getByRole('row').all()).slice(1);
      return Promise.all(
        rows.map(async (row) => {
          const [language, id, name, reason] = await row.getByRole('cell').allTextContents();
          return { language, id, name, reason: reasons[reason!] };
        })
      );
    };
    expect(before.rows).toEqual(await readQueue());
    expect(before.rows).toContainEqual({
      language: 'ru',
      id: 'age1667-almond',
      name: 'Миндальное молоко',
      reason: 'foreign-text',
    });
    expect(before.rows).toContainEqual(
      expect.objectContaining({ id: 'age1667-no-image', reason: 'missing-image' })
    );
    expect(before.rows).not.toContainEqual(expect.objectContaining({ id: 'age1667-neutral' }));
    const totals = page.getByRole('region', { name: 'Итоги' }).getByRole('row');
    for (const total of before.totals) {
      const row = totals.filter({
        has: page.getByRole('rowheader', { name: total.language, exact: true }),
      });
      expect(await row.getByRole('cell').allTextContents()).toEqual(
        [total['foreign-text'], total['missing-image'], total.unlabelled].map(String)
      );
    }

    const coffee = page.locator('details').filter({ hasText: 'Кофе молотый' });
    const foreignPreview = 'https://unapproved.invalid/f/preview.webp';
    const foreignRequests: string[] = [];
    await page.route(foreignPreview, (route) => {
      foreignRequests.push(route.request().url());
      return route.abort();
    });
    await page.route(brokenPreview, (route) => route.fulfill({ status: 404 }));
    for (const imageUrl of [foreignPreview, brokenPreview]) {
      await db.product.update({ where: { id: 'age1667-mark' }, data: { imageUrl } });
      await page.reload();
      await coffee.locator('summary').click();
      await expect(coffee.getByText('Предпросмотр этого адреса недоступен.')).toBeVisible();
      await expect(coffee.getByRole('img')).toHaveCount(0);
      await expect(coffee.getByRole('button', { name: 'Без текста' })).toHaveCount(0);
      expect(
        (await db.product.findUniqueOrThrow({ where: { id: 'age1667-mark' } })).imageTextLocale
      ).toBeNull();
    }
    expect(foreignRequests).toEqual([]);

    await db.product.update({ where: { id: 'age1667-mark' }, data: { imageUrl: oldMark } });
    await page.reload();
    await coffee.locator('summary').click();
    await expect(page.getByRole('img', { name: 'Кофе молотый' })).toHaveAttribute('src', oldMark);
    await db.product.update({ where: { id: 'age1667-mark' }, data: { imageUrl: newMark } });
    await page.getByRole('button', { name: 'Без текста' }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Картинка или её метка изменилась' })
    ).toBeVisible();
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: 'age1667-mark' } })).imageTextLocale
    ).toBeNull();

    await page.reload();
    await page.locator('summary').getByText('Кофе молотый').click();
    await expect(page.getByRole('img', { name: 'Кофе молотый' })).toHaveAttribute('src', newMark);
    await expect(coffee.getByRole('button', { name: 'Без текста' })).toBeVisible();
    const shown = await db.product.findUniqueOrThrow({ where: { id: 'age1667-mark' } });
    await db.product.update({
      where: { id: shown.id },
      data: { imageUrl: newMark, updatedAt: new Date(shown.updatedAt.getTime() + 1) },
    });
    await coffee.getByRole('button', { name: 'Без текста' }).click();
    await expect(coffee.getByRole('alert')).toContainText('Картинка или её метка изменилась');
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: shown.id } })).imageTextLocale
    ).toBeNull();

    await page.reload();
    await coffee.locator('summary').click();
    await page.getByRole('button', { name: 'Без текста' }).click();
    await expect(page.getByText('Все основные картинки размечены.')).toBeVisible();
    const after = await downloadReport(page);
    expect(after.rows).toEqual(await readQueue());
    expect(after.totals.map((total: { unlabelled: number }) => total.unlabelled)).toEqual([
      0, 0, 0,
    ]);

    await page.goto(`/categories/${categoryId}/products`);
    // The buyer path uses the actual catalogue API and ProductCard component.
    const cardImage = (name: string) =>
      page.getByTestId('product-card').getByRole('img', { name, exact: true });
    const optimized = (address: string) =>
      new RegExp(encodeURIComponent(address).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    await expect(cardImage('Кефир')).toHaveAttribute('src', optimized(primary));
    await expect(cardImage('Арбуз')).toHaveAttribute('src', optimized(legacy));
    await page
      .getByRole('group', { name: /Сменить язык/ })
      .getByRole('button', { name: 'en' })
      .click();
    await expect(cardImage('Kefir')).toHaveAttribute('src', optimized(english));
    await expect(cardImage('Watermelon')).toHaveAttribute('src', optimized(legacy));
    await installBrowserSelector(page);
    await expectSpanishPictures(page, english);

    await writeFile(
      path,
      JSON.stringify({ sourceRef: `${group}:es`, groupKey: group, locale: 'es', imageUrl: spanish })
    );
    const run = (databaseUrl: string, ...args: string[]) =>
      spawnSync(process.execPath, [entry, script, ...args], {
        env: { ...process.env, DATABASE_URL: databaseUrl },
        encoding: 'utf8',
        timeout: 10_000,
      });
    const cli = (...args: string[]) => {
      const result = run(url, ...args);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const where = { id: 'age1667-browser-variant' };
    const manual = await db.productVariant.update({
      where,
      data: { localizedImages: { en: english, es: legacy } },
    });
    const translatedBefore = await db.product.findUniqueOrThrow({ where: { id: products[0]!.id } });
    const conflict = run(url, 'import', path);
    expect(conflict.status, conflict.stderr).toBe(1);
    expect(conflict.stderr).toContain(`variant ${where.id}: независимая картинка для языка es`);
    expect(
      await db.emojiLibraryItem.findUnique({ where: { sourceRef: `${group}:es` } })
    ).toBeNull();
    expect(await db.product.findUnique({ where: { id: translatedBefore.id } })).toEqual(
      translatedBefore
    );
    expect(await db.productVariant.findUnique({ where })).toEqual(manual);
    await db.productVariant.update({ where, data: { localizedImages: { en: english } } });

    expect(cli('import', path)).toEqual({
      libraryChanged: true,
      changed: { product: 1, variant: 1 },
    });
    const imported = await db.emojiLibraryItem.findUniqueOrThrow({
      where: { sourceRef: `${group}:es`, imageUrl: spanish },
    });
    images.push(imported.id);
    expect(cli('import', path)).toEqual({
      libraryChanged: false,
      changed: { product: 0, variant: 0 },
    });
    expect(cli('audit')).toEqual({ findings: [], unconfirmed: [] });

    await expectSpanishPictures(page, spanish);

    await db.product.update({
      where: { id: 'age1667-legacy' },
      data: { imageUrl: ungroupedUpload },
    });
    await db.productVariant.update({
      where: { id: 'age1667-browser-variant' },
      data: { localizedImages: { en: english, es: spanish, de: ungroupedUpload } },
    });
    const unconfirmed = run(url, 'audit');
    expect(unconfirmed.status, unconfirmed.stderr).toBe(1);
    expect(JSON.parse(unconfirmed.stdout)).toEqual({
      findings: [
        expect.objectContaining({
          kind: 'product',
          id: 'age1667-legacy',
          reason: 'связь не подтверждена',
          actual: ungroupedUpload,
        }),
        expect.objectContaining({
          kind: 'variant',
          id: 'age1667-browser-variant',
          reason: 'связь не подтверждена',
          actual: ungroupedUpload,
        }),
      ],
      unconfirmed: [expect.objectContaining({ imageUrl: ungroupedUpload })],
    });
    await db.product.update({ where: { id: 'age1667-legacy' }, data: { imageUrl: legacy } });

    await db.productVariant.update({
      where: { id: 'age1667-browser-variant' },
      data: { localizedImages: { en: english } },
    });
    const discrepancy = run(url, 'audit');
    expect(discrepancy.status, discrepancy.stderr).toBe(1);
    expect(JSON.parse(discrepancy.stdout).findings).toEqual([
      expect.objectContaining({ id: 'age1667-browser-variant', locale: 'es', expected: [spanish] }),
    ]);
    expect(run('', 'audit').status).toBe(2);
    expect(run(url, 'import', join(directory, 'missing.json')).status).toBe(2);
  };
  await withCleanup(scenario, {
    category: () => db.category.deleteMany({ where: { id: { in: categories } } }),
    images: () => db.emojiLibraryItem.deleteMany({ where: { id: { in: images } } }),
    folder: () => rm(directory, { recursive: true, force: true }),
    client: () => db.$disconnect(),
  });
});
