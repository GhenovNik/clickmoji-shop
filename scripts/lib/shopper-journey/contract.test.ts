// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { catalogueRows, shoppingPlan } from './catalogue.mjs';
import { USAGE } from './options.mjs';
import {
  DOWNLOAD_HOSTS,
  NETWORK_SCOPE,
  PHASES,
  PLAYWRIGHT,
  STEP_REQUESTS,
  STEPS,
} from './plan.mjs';
import { takeNotes, watchBottomNavigation } from './visitor-navigation.mjs';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const sources = (directory: string) =>
  readdirSync(join(root, directory))
    .filter((name) => /\.(mjs|cjs|ts)$/.test(name) && !name.endsWith('.test.ts'))
    .map((name) => `${directory}/${name}`);
const config = 'playwright.shopper-journey.config.ts';
const scenario = 'tests/shopper-journey/journey.spec.ts';

describe('contract of the shopper journey', () => {
  it('never mentions the sign-in bypass in anything that a run uses', () => {
    const files = [
      config,
      'scripts/shopper-journey.mjs',
      ...sources('scripts/lib/shopper-journey'),
      ...sources('tests/shopper-journey'),
    ];
    expect(files.length).toBeGreaterThan(12);
    for (const file of files)
      expect(read(file), file).not.toMatch(/AUTH_BYPASS|clickmoji-e2e-auth|e2e-auth-bypass/);
  });

  it('keeps its own configuration and directory, outside the ordinary suite', () => {
    expect(read(config)).toContain("testDir: './tests/shopper-journey'");
    expect(read(config)).not.toContain('webServer:');
    expect(read(config)).toContain("serviceWorkers: 'block'");
    expect(read(config)).toContain("locale: 'ru-RU'");
    expect(read('playwright.config.ts')).toContain("testDir: './tests/e2e'");
  });

  it('intercepts only foreign addresses and, on request, the broken step', () => {
    const text = read(scenario);
    const uses = text.match(/\b\w+\.route\w*\(/g);
    expect(uses).toEqual(['context.route(', 'context.routeWebSocket(', 'page.route(']);
    expect(text).toContain('context.route(isForeign,');
    expect(text).toContain('context.routeWebSocket(isForeign,');
    expect(text).toMatch(/if \(journey\.breakStep === step\) \{[^}]*?await page\.route\(/);
    expect(text).not.toMatch(/fulfill|routeFromHAR|addInitScript|setExtraHTTPHeaders|addCookies/);
  });

  it('adds one script to the page, and that one only reads it', () => {
    const files = sources('tests/shopper-journey');
    const added = files.flatMap((file) =>
      (
        read(file).match(/addInitScript\([^)]*\)|addScriptTag|exposeFunction|exposeBinding/g) ?? []
      ).map((use) => [file, use])
    );
    expect(added).toEqual([
      ['tests/shopper-journey/observer.ts', 'addInitScript(watchBottomNavigation, OBSERVER)'],
    ]);
    for (const script of [watchBottomNavigation, takeNotes])
      expect(String(script)).not.toMatch(
        /fetch|XMLHttp|WebSocket|Beacon|import|Storage|cookie|setAttribute|innerHTML|append|remove|click|dispatch/i
      );
  });

  it('says the same about connections in the guide as in the report', () => {
    const guide = read('TESTING_GUIDE.md').replace(/\s+/g, ' ');
    for (const text of Object.values(NETWORK_SCOPE)) expect(guide).toContain(text);
    for (const host of DOWNLOAD_HOSTS) expect(guide).toContain(`\`${host.replace(':443', '')}\``);
    expect(guide).not.toMatch(/only outside traffic/i);
  });

  it('gives automation a start without npm, with a clean environment and a check', () => {
    const [, block] = /### A result you can trust[\s\S]*?```bash\n([\s\S]*?)```/.exec(
      read('TESTING_GUIDE.md')
    )!;
    expect(block).toMatch(/env -i [^\n]*node scripts\/shopper-journey\.mjs "\$@"/);
    expect(block).toContain('shotsPrefix()');
    expect(block).toContain('mktemp -d "${prefix}XXXXXX"');
    expect(block).toMatch(/journey --output "\$output" && journey --check --output "\$output"/);
    expect(block).not.toMatch(/npm|NODE_OPTIONS/);
  });

  it('names the browser of the locked Playwright', () => {
    const lock = JSON.parse(read('package-lock.json'));
    expect(lock.packages['node_modules/playwright-core'].version).toBe(PLAYWRIGHT.version);
    const core = dirname(require.resolve('playwright-core/package.json'));
    const { browsers } = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8'));
    const shell = browsers.find(
      (browser: { name: string }) => browser.name === 'chromium-headless-shell'
    );
    expect(shell.revision).toBe(PLAYWRIGHT.chromiumHeadlessShell);
  });

  it('knows a request for every step and describes the command in the guide', () => {
    expect(Object.keys(STEP_REQUESTS)).toEqual(STEPS);
    const guide = read('TESTING_GUIDE.md');
    expect(guide).toContain('npm run shopper-journey');
    for (const text of [guide, USAGE]) {
      expect(text).toContain('/Volumes/980proData/devdisk/tmp/shots-AGE-2024-');
      expect(text).not.toContain('artifacts/AGE-2024');
    }
    for (const word of [...STEPS, ...Object.keys(PHASES)]) expect(guide).toContain(`\`${word}\``);
    expect(JSON.parse(read('package.json')).scripts['shopper-journey']).toBe(
      'node scripts/shopper-journey.mjs'
    );
  });

  it('has an invented catalogue that needs no network, and a choice from it', () => {
    const rows = catalogueRows('0123456789abcdef');
    const products = rows.flatMap((row) => row.products.create);
    const variants = products.flatMap((product) => product.variants.create);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const { imageUrl } of [...rows, ...products, ...variants])
      expect(imageUrl).toMatch(/^data:image\/svg\+xml,/);
    const picks = shoppingPlan('0123456789abcdef').flatMap(({ items }) => items);
    expect(picks.length).toBeGreaterThanOrEqual(3);
    expect(products.length).toBeGreaterThan(picks.length);
    expect(picks.filter((pick) => pick.variantId)).toHaveLength(1);
    for (const pick of picks) {
      const product = products.find(({ id }) => id === pick.productId);
      expect(product?.name).toBe(pick.product);
      if (pick.variantId)
        expect(product?.variants.create.map(({ id }) => id)).toContain(pick.variantId);
    }
  });
});
