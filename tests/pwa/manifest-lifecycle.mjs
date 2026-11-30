import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const candidate = await readFile('public/sw.js', 'utf8');
const old = await readFile('tests/pwa/sw-v2.fixture.js', 'utf8');
let phase = 'old';
let manifestRequests = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
    return res.end(
      phase === 'old' ? old : candidate + (phase === 'fail' ? '\n// failure update' : '')
    );
  }
  if (url.pathname === '/manifest.json') {
    manifestRequests.push({ phase, headers: req.headers });
    if (phase === 'fail') {
      res.writeHead(503);
      return res.end('failure');
    }
    const version = phase === 'old' ? 'v2' : 'v3';
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json',
      'Cache-Control': 'public, max-age=3600',
      ETag: `"${version}"`,
    });
    return res.end(version);
  }
  if (url.pathname === '/offline.html') return res.end('offline fallback');
  if (url.pathname === '/icon.svg') return res.end('<svg/>');
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><title>fixture</title>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
});
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  assert.equal(await page.evaluate(() => fetch('/manifest.json').then((r) => r.text())), 'v2');
  phase = 'new';
  await page.evaluate(async () => {
    const changed = new Promise((resolve) =>
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
    );
    await (await navigator.serviceWorker.ready).update();
    await changed;
  });
  await page.waitForFunction(async () => !(await caches.keys()).includes('clickmoji-cache-v2'));
  await page.reload();
  assert.equal(await page.evaluate(() => fetch('/manifest.json').then((r) => r.text())), 'v3');
  assert.ok(
    manifestRequests.some((r) => r.phase === 'new'),
    'new install must contact origin'
  );
  assert.deepEqual(await page.evaluate(() => caches.keys()), ['clickmoji-cache-v3']);
  phase = 'fail';
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    const installed = new Promise((resolve) =>
      reg.addEventListener(
        'updatefound',
        () => {
          const worker = reg.installing;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'redundant') resolve();
          });
        },
        { once: true }
      )
    );
    await reg.update();
    await installed;
  });
  assert.deepEqual(await page.evaluate(() => caches.keys()), ['clickmoji-cache-v3']);
  await context.setOffline(true);
  await page.goto(`${origin}/offline-test`);
  assert.equal(await page.locator('body').innerText(), 'offline fallback');
  console.log('manifest lifecycle passed', JSON.stringify(manifestRequests));
} finally {
  await browser.close();
  server.close();
}
