import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type Request, type TestInfo } from '@playwright/test';
import sharp from 'sharp';
import { createShoppingItem, E2E_LIST_ID, mockAuthenticatedShopping } from './fixtures/auth';

// AGE-2096: text of a list from a photo or a screenshot. The recognizer is the real one, with the
// files the build serves; only our API is faked, as in every browser test.

type Language = 'ru' | 'en' | 'es';
type Copy = typeof import('../../src/i18n/messages/ru/lists.json');
const copyOf = (language: Language): Copy =>
  JSON.parse(readFileSync(`src/i18n/messages/${language}/lists.json`, 'utf8'));
const picture = (name: string) => path.join('tests/e2e/fixtures/pictures', name);
// The case of a letter is the recognizer's guess and does not matter to the import.
const lists: Record<Language, { file: string; lines: RegExp[] }> = {
  ru: {
    file: picture('list-ru.png'),
    lines: [/Молоко 2 л/i, /Хлеб белый 1 шт/i, /Яблоки 1,5 кг/i, /Помидоры 500 г/i, /Сыр 300 г/i],
  },
  en: {
    file: picture('list-en.jpg'),
    // The unit is not checked: the recognizer misreads the lone "l" of "2 l" here, as "2 |".
    lines: [/Milk 2/i, /White bread 1 pc/i, /Apples 1\.5 kg/i, /Tomatoes 500 g/i, /Butter 250 g/i],
  },
  es: {
    file: picture('list-es.png'),
    // The unit is not checked: the recognizer misreads the lone "l" of "2 l" here, as "21".
    lines: [/Leche 2/i, /Pan blanco 1 ud/i, /Manzanas 1,5 kg/i, /Tomates 500 g/i, /Queso 300 g/i],
  },
};
const READING = { timeout: 60_000 };

async function openWindow(page: Page, language: Language) {
  const requests: Request[] = [];
  page.context().on('request', (request) => requests.push(request));
  await page.setViewportSize({ width: 375, height: 667 });
  await mockAuthenticatedShopping(page, [createShoppingItem('seed-item')]);
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: language, domain: 'localhost', path: '/' }]);
  await page.goto(`/lists/${E2E_LIST_ID}`);
  await page.getByRole('button', { name: copyOf(language).listPage.importFromText }).click();
  const copy = copyOf(language).importModal;
  const dialog = page.getByRole('dialog', { name: copy.title });
  return {
    copy,
    dialog,
    requests,
    field: dialog.getByRole('textbox', { name: copy.textLabel }),
    choose: dialog.getByRole('button', { name: copy.picture, exact: true }),
    stop: dialog.getByRole('button', { name: copy.pictureStop, exact: true }),
    file: dialog.locator('input[type="file"]'),
    submit: dialog.getByRole('button', { name: copy.import, exact: true }),
  };
}

const recognizerFiles = (requests: Request[]) =>
  requests.map((request) => new URL(request.url())).filter((url) => url.pathname.includes('ocr'));

/** An address that only the code of the library has. */
const LIBRARY = 'npm/tesseract.js@';

async function libraryChunks(page: Page, requests: Request[]) {
  const scripts = [...new Set(requests.map((request) => request.url()))].filter((url) =>
    /\/_next\/static\/.*\.js$/.test(url)
  );
  expect(scripts.length).toBeGreaterThan(0);
  const held = await Promise.all(
    scripts.map(async (url) => (await (await page.request.get(url)).text()).includes(LIBRARY))
  );
  return scripts.filter((_url, index) => held[index]);
}

async function snapshot(page: Page, testInfo: TestInfo, name: string) {
  // The page and the scrolling part of the window: nothing is wider than the phone.
  const overflow = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('[role="dialog"], [role="dialog"] *')]
      .filter((node) => node.scrollWidth > node.clientWidth && node.clientWidth > 0)
      .filter((node) => getComputedStyle(node).overflowX !== 'visible')
      .map((node) => node.className)
  );
  expect(overflow).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath(`picture-375-${name}.png`),
    // Puts the opacity transition of the buttons at its end instead of catching it halfway.
    animations: 'disabled',
  });
}

for (const language of ['ru', 'en', 'es'] as const) {
  test(`reads a ${language} picture on the device and imports only the edited text @smoke`, async ({
    page,
    baseURL,
  }, testInfo) => {
    test.setTimeout(120_000);
    const window = await openWindow(page, language);
    const imports: Array<{ text: string }> = [];
    await page.route('**/api/lists/import-text', async (route) => {
      imports.push(route.request().postDataJSON());
      await route.fulfill({ status: 503, json: { error: 'Fixture' } });
    });
    await window.field.fill('1 kg');
    await snapshot(page, testInfo, `${language}-1-before`);

    // Typing alone loads nothing of the recognizer.
    await page.waitForLoadState('networkidle');
    expect(recognizerFiles(window.requests)).toEqual([]);
    expect(await libraryChunks(page, window.requests)).toHaveLength(0);

    // The language file waits, so that the reading lasts until it has been looked at.
    let goOn!: () => void;
    const lookedAt = new Promise<void>((resolve) => (goOn = resolve));
    await page.context().route('**/ocr-v7/*.traineddata.gz', async (route) => {
      await lookedAt;
      await route.continue();
    });
    await expect(window.submit).toBeEnabled();
    const before = window.requests.length;
    await window.choose.focus();
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    await (await chooser).setFiles(lists[language].file);
    await expect(window.stop).toBeFocused();
    await expect(window.dialog.getByText(window.copy.pictureReading)).toBeVisible();
    await expect(window.submit).toBeDisabled();
    await snapshot(page, testInfo, `${language}-2-reading`);
    goOn();

    await expect(window.dialog.getByText(window.copy.pictureDone)).toBeVisible(READING);
    await expect(window.submit).toBeEnabled();
    const text = await window.field.inputValue();
    expect(text).toMatch(/^1 kg\n/);
    for (const line of lists[language].lines) expect(text).toMatch(line);
    await snapshot(page, testInfo, `${language}-3-text`);

    // The recognizer came from our origin, nothing was sent anywhere, and no worker is left.
    const during = window.requests.slice(before);
    const files = recognizerFiles(during).map((url) => url.pathname);
    expect(files).toContain('/ocr-v7/worker.min.js');
    expect(files.some((name) => /tesseract-core.*-lstm\.wasm\.js$/.test(name))).toBe(true);
    expect(files.some((name) => name.endsWith('.traineddata.gz'))).toBe(true);
    expect(await libraryChunks(page, window.requests)).toHaveLength(1);
    for (const request of during) {
      expect(['data:', 'blob:', new URL(baseURL!).origin]).toContain(
        request.url().startsWith('http')
          ? new URL(request.url()).origin
          : new URL(request.url()).protocol
      );
      expect(request.method(), request.url()).toBe('GET');
      expect(request.postDataBuffer(), request.url()).toBeNull();
    }
    expect(imports).toEqual([]);
    await expect.poll(() => page.workers().length).toBe(0);

    const edited = text.replace('1 kg\n', '');
    await window.field.fill(edited);
    await window.submit.click();
    await expect.poll(() => imports.length).toBe(1);
    expect(imports[0].text).toBe(edited.trim());
  });
}

test('reads a 48-megapixel phone photo that is upright only by its EXIF orientation @smoke', async ({
  page,
}) => {
  test.setTimeout(180_000);
  // Stored lying on its side, as a phone does: orientation 6 means "turn 90 degrees clockwise".
  const buffer = await sharp(lists.en.file)
    .rotate(-90) // sharp turns before it resizes
    .resize(8064, 6048, { fit: 'contain', background: '#7d6a58' })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 85 })
    .toBuffer();
  const stored = await sharp(buffer).metadata();
  expect([stored.width, stored.height, stored.orientation]).toEqual([8064, 6048, 6]);
  const window = await openWindow(page, 'en');
  await window.file.setInputFiles({ name: 'IMG_0001.jpg', mimeType: 'image/jpeg', buffer });
  await expect(window.dialog.getByText(window.copy.pictureDone)).toBeVisible({ timeout: 120_000 });
  const text = await window.field.inputValue();
  for (const line of lists.en.lines) expect(text).toMatch(line);
});

for (const [name, blocked] of [
  ['worker', '**/ocr-v7/worker.min.js'],
  ['core', '**/ocr-v7/*.wasm.js'],
  ['language', '**/ocr-v7/*.traineddata.gz'],
] as const) {
  test(`a ${name} file that does not load is reported, and the next try works @smoke`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const window = await openWindow(page, 'ru');
    await window.field.fill('Соль');
    await page.context().route(blocked, (route) => route.abort());
    await window.file.setInputFiles(lists.ru.file);
    await expect(
      window.dialog.getByRole('alert').getByText(window.copy.pictureFailed.recognizer)
    ).toBeVisible(READING);
    await expect(window.field).toHaveValue('Соль');
    await expect.poll(() => page.workers().length).toBe(0);

    await page.context().unroute(blocked);
    await window.file.setInputFiles(lists.ru.file);
    await expect(window.field).toHaveValue(/^Соль\n[^]*Молоко 2 л/, READING);
    await expect(window.dialog.getByRole('alert')).toHaveCount(0);
  });
}

for (const language of ['ru', 'en', 'es'] as const) {
  test(`explains an unreadable file and a picture without text in ${language} @smoke`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const window = await openWindow(page, language);
    const alert = window.dialog.getByRole('alert');
    await window.field.fill('1 kg');
    await window.file.setInputFiles({
      name: 'broken.png',
      mimeType: 'image/png',
      buffer: Buffer.from('this is not a picture'),
    });
    await expect(alert).toHaveText(
      window.copy.pictureFailed.picture.replace('{megabytes}', '25').replace('{megapixels}', '65')
    );
    await alert.scrollIntoViewIfNeeded();
    await snapshot(page, testInfo, `${language}-4-error`);
    expect(recognizerFiles(window.requests)).toEqual([]);

    const blank = await sharp({
      create: { width: 600, height: 400, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    await window.file.setInputFiles({ name: 'blank.png', mimeType: 'image/png', buffer: blank });
    await expect(alert).toHaveText(window.copy.pictureFailed.empty, READING);
    await expect(window.field).toHaveValue('1 kg');
  });
}

test('stops a recognizer that is still loading at once, by the button and by closing @smoke', async ({
  page,
}) => {
  const window = await openWindow(page, 'ru');
  await window.field.fill('Соль');
  // The language file never arrives, so the library itself would never end its worker.
  await page.context().route('**/ocr-v7/*.traineddata.gz', () => {});
  const start = async () => {
    const asked = page.context().waitForEvent('request', (r) => r.url().endsWith('.gz'));
    await window.file.setInputFiles(lists.ru.file);
    await asked;
    expect(page.workers()).toHaveLength(1);
  };
  await start();
  await window.stop.focus();
  await page.keyboard.press('Enter');
  await expect(window.choose).toBeEnabled({ timeout: 1000 });
  await expect(window.choose).toBeFocused();
  await expect.poll(() => page.workers().length, { timeout: 2000 }).toBe(0);
  await expect(window.field).toHaveValue('Соль');
  await expect(window.dialog.getByRole('alert')).toHaveCount(0);

  await start();
  await page.keyboard.press('Escape');
  await expect(window.dialog).toHaveCount(0);
  await expect.poll(() => page.workers().length, { timeout: 2000 }).toBe(0);
});

test('serves the recognizer and its licences without a session @smoke', async ({ request }) => {
  for (const name of [
    'worker.min.js',
    'worker.min.js.LICENSE.txt',
    'tesseract-core-lstm.wasm.js',
    'tesseract-core-simd-lstm.wasm.js',
    'tesseract-core-relaxedsimd-lstm.wasm.js',
    'eng.traineddata.gz',
    'rus.traineddata.gz',
    'spa.traineddata.gz',
    'LICENSE.tesseract.js.txt',
    'LICENSE.tesseract.js-core.txt',
    'LICENSE.language-data.txt',
    'NOTICES.txt',
  ]) {
    const response = await request.get(`/ocr-v7/${name}`, { maxRedirects: 0 });
    expect(response.status(), name).toBe(200);
    if (name.endsWith('.txt')) expect(await response.text(), name).toMatch(/licen[cs]e/i);
  }
  const packages = JSON.parse(readFileSync('package.json', 'utf8')).dependencies;
  expect(packages['tesseract.js']).toBe('7.0.0');
});
