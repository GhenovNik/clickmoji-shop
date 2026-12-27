import { defineConfig, devices } from '@playwright/test';
import { disposableDatabaseUrl } from './tests/e2e/fixtures/family-db';
import { MY_PRODUCTS_DB_ENV, MY_PRODUCTS_ORIGIN } from './tests/e2e/fixtures/my-products-servers';

// The screens of «My products» with a real server and a real database (AGE-2090, AC-9, AC-12,
// AC-17, AC-18 and AC-20). The database is a disposable, migrated one on this machine:
//   MY_PRODUCTS_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<name>_test \
//     npx playwright test --config playwright.my-products.config.ts
// The ordinary configuration has no database and skips this file.
const databaseUrl = disposableDatabaseUrl(MY_PRODUCTS_DB_ENV, process.env[MY_PRODUCTS_DB_ENV]);
const phone = { viewport: { width: 375, height: 812 }, screen: { width: 375, height: 812 } };

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'my-products.spec.ts',
  outputDir: process.env.MY_PRODUCTS_E2E_OUTPUT ?? 'test-results/my-products',
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: {
    baseURL: MY_PRODUCTS_ORIGIN,
    serviceWorkers: 'block',
    actionTimeout: 8_000,
    ...devices['Pixel 5'],
    ...phone,
  },
  webServer: {
    command: `npm run build && npm run start -- --hostname 127.0.0.1 --port ${new URL(MY_PRODUCTS_ORIGIN).port}`,
    url: `${MY_PRODUCTS_ORIGIN}/api/auth/csrf`,
    reuseExistingServer: Boolean(process.env.MY_PRODUCTS_E2E_REUSE_SERVER),
    timeout: 300_000,
    env: {
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: 'age-2090-local-only',
      NEXTAUTH_SECRET: 'age-2090-local-only',
      AUTH_URL: MY_PRODUCTS_ORIGIN,
      NEXTAUTH_URL: MY_PRODUCTS_ORIGIN,
      // Neither a shared limiter, nor a mail, nor an AI provider may be reached from here.
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
      RESEND_API_KEY: '',
      OPENAI_API_KEY: '',
      GOOGLE_GENAI_API_KEY: '',
      GEMINI_API_KEY: '',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  },
});
