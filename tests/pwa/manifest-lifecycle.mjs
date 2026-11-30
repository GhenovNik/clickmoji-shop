import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const candidate = await readFile(process.env.SW_CANDIDATE || 'public/sw.js', 'utf8');
const currentManifest = await readFile('public/manifest.json', 'utf8');
const oldManifest = JSON.stringify({ ...JSON.parse(currentManifest), icons: JSON.parse(currentManifest).icons.filter(i => i.type === 'image/svg+xml') });
for (const generation of ['v2', 'v3']) {
  const old = await readFile(`tests/pwa/sw-${generation}.fixture.js`, 'utf8');
  let phase = 'old';
  let requests = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
      return res.end(phase === 'old' ? old : (phase === 'fail' ? candidate.replaceAll('clickmoji-cache-v4', 'clickmoji-cache-v5') + '\n// failed update' : candidate));
    }
    if (path === '/manifest.json') {
      requests.push(phase);
      if (phase === 'fail') { res.writeHead(503); return res.end('failed'); }
      res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' });
      return res.end(phase === 'old' ? oldManifest : currentManifest);
    }
    if (path === '/offline.html') return res.end('offline fallback');
    if (path === '/icon.svg') return res.end('<svg/>');
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>fixture</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(origin);
    // Prime the HTTP cache without a service worker, then prove it is fresh but obsolete.
    assert.equal(await page.evaluate(() => fetch('/manifest.json').then(r => r.text())), oldManifest);
    const count = requests.length;
    phase = 'new';
    assert.equal(await page.evaluate(() => fetch('/manifest.json').then(r => r.text())), oldManifest);
    assert.equal(requests.length, count, 'positive control must hit fresh HTTP cache');
    phase = 'old';
    await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready; });
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    assert.equal(await page.evaluate(() => fetch('/manifest.json').then(r => r.text())), oldManifest);
    phase = 'new';
    await page.evaluate(async () => {
      const changed = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
      await (await navigator.serviceWorker.ready).update();
      await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('controllerchange timeout')), 10000))]);
    });
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    assert.ok(!(await page.evaluate(() => caches.keys())).includes('clickmoji-cache-' + generation));
    assert.equal(await page.evaluate(() => fetch('/manifest.json').then(r => r.text())), currentManifest, 'controlling worker serves current manifest bytes');
    assert.equal(await page.evaluate(() => caches.open('clickmoji-cache-v4').then(c => c.match('/manifest.json')).then(r => r.text())), currentManifest);
    assert.ok(requests.includes('new'), 'new install must contact origin');
    phase = 'fail';
    await page.evaluate(() => { window.previousController = navigator.serviceWorker.controller; });
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      const failed = new Promise(resolve => reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        worker.addEventListener('statechange', () => { if (worker.state === 'redundant') resolve(); });
      }, { once: true }));
      await reg.update();
      await Promise.race([failed, new Promise((_, reject) => setTimeout(() => reject(new Error('failed install timeout')), 10000))]);
    });
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller === window.previousController), true);
    assert.equal(await page.evaluate(() => caches.open('clickmoji-cache-v4').then(c => c.match('/manifest.json')).then(r => r.text())), currentManifest);
    assert.equal(await page.evaluate(() => fetch('/manifest.json').then(r => r.text())), currentManifest);
    await context.setOffline(true);
    await page.goto(`${origin}/offline-test`);
    assert.equal(await page.locator('body').innerText(), 'offline fallback');
    console.log(`${generation} lifecycle passed`);
  } finally { await browser.close(); server.close(); }
}
