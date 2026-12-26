import { defineConfig, devices } from '@playwright/test';
import { disposableDatabaseUrl } from './tests/e2e/fixtures/family-db';
import {
  OWN_VARIANTS_DB_ENV,
  OWN_VARIANTS_OFF_ORIGIN,
  OWN_VARIANTS_ON_ORIGIN,
} from './tests/e2e/fixtures/own-variants-servers';

// The screens of the own variants with real servers and a real database (AGE-1980, AC-9).
// The database is a disposable, migrated one on this machine:
//   OWN_VARIANTS_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<name>_test \
//     npx playwright test --config playwright.own-variants.config.ts
// The ordinary configuration has no database and skips this file.
const databaseUrl = disposableDatabaseUrl(OWN_VARIANTS_DB_ENV, process.env[OWN_VARIANTS_DB_ENV]);
const video = Boolean(process.env.OWN_VARIANTS_E2E_VIDEO);

const server = (origin: string, switchValue: string, before = '') => ({
  command: `${before}npm run start -- --hostname 127.0.0.1 --port ${new URL(origin).port}`,
  url: `${origin}/api/auth/csrf`,
  reuseExistingServer: Boolean(process.env.OWN_VARIANTS_E2E_REUSE_SERVER),
  timeout: 300_000,
  env: {
    DATABASE_URL: databaseUrl,
    OWN_VARIANTS_ENABLED: switchValue,
    FAMILY_LISTS_ENABLED: '1',
    AUTH_SECRET: 'age-1980-local-only',
    NEXTAUTH_SECRET: 'age-1980-local-only',
    AUTH_URL: origin,
    NEXTAUTH_URL: origin,
    // Neither a shared limiter, nor a mail, nor an AI provider may be reached from here.
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    RESEND_API_KEY: '',
    OPENAI_API_KEY: '',
    GOOGLE_GENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    NEXT_TELEMETRY_DISABLED: '1',
  },
});

const phone = { viewport: { width: 375, height: 812 }, screen: { width: 375, height: 812 } };
const desktop = { viewport: { width: 1280, height: 900 } };

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'own-variants.spec.ts',
  outputDir: process.env.OWN_VARIANTS_E2E_OUTPUT ?? 'test-results/own-variants',
  fullyParallel: true,
  workers: 2,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: {
    baseURL: OWN_VARIANTS_ON_ORIGIN,
    serviceWorkers: 'block',
    actionTimeout: 8_000,
    // A recording is for a person: slow enough to read the screens.
    launchOptions: { slowMo: video ? 700 : 0 },
  },
  projects: [
    { name: 'phone-chromium', use: { ...devices['Pixel 5'], ...phone } },
    { name: 'phone-webkit', use: { ...devices['iPhone 13'], ...phone } },
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'], ...desktop } },
    { name: 'desktop-webkit', use: { ...devices['Desktop Safari'], ...desktop } },
  ],
  // One after another: the second server uses the build of the first.
  webServer: [
    server(OWN_VARIANTS_ON_ORIGIN, '1', 'npm run build && '),
    server(OWN_VARIANTS_OFF_ORIGIN, '0'),
  ],
});
