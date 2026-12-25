import { defineConfig, devices } from '@playwright/test';
import {
  FAMILY_DB_ENV,
  FAMILY_OFF_ORIGIN,
  FAMILY_ON_ORIGIN,
  familyDatabaseUrl,
} from './tests/e2e/fixtures/family-db';
import { FAKE_PROVIDER_ORIGIN } from './tests/e2e/fixtures/family-provider';

// The family lists with two browsers, real servers and a real database (AGE-2097, AC-6, AC-12).
// The database is a disposable, migrated one on this machine:
//   FAMILY_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<name>_test \
//     npx playwright test --config playwright.family.config.ts
// The ordinary configuration has no database and skips this file.
const databaseUrl = familyDatabaseUrl(process.env[FAMILY_DB_ENV]);

const server = (origin: string, switchValue: string, before = '') => ({
  command: `${before}npm run start -- --hostname 127.0.0.1 --port ${new URL(origin).port}`,
  url: `${origin}/api/auth/csrf`,
  reuseExistingServer: Boolean(process.env.FAMILY_E2E_REUSE_SERVER),
  timeout: 300_000,
  env: {
    DATABASE_URL: databaseUrl,
    FAMILY_LISTS_ENABLED: switchValue,
    AUTH_SECRET: 'age-2097-local-only',
    NEXTAUTH_SECRET: 'age-2097-local-only',
    AUTH_URL: origin,
    NEXTAUTH_URL: origin,
    // Neither a shared limiter, nor a mail, nor a real AI provider may be reached from here.
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    RESEND_API_KEY: '',
    OPENAI_API_KEY: '',
    // The drafts of new products come from the fake of the test.
    GOOGLE_GENAI_API_KEY: 'local-only',
    GEMINI_API_KEY: '',
    GOOGLE_GEMINI_BASE_URL: FAKE_PROVIDER_ORIGIN,
    NEXT_TELEMETRY_DISABLED: '1',
  },
});

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'family.spec.ts',
  outputDir: process.env.FAMILY_E2E_OUTPUT ?? 'test-results/family',
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 12_000 },
  reporter: 'list',
  use: {
    ...devices['Pixel 5'],
    baseURL: FAMILY_ON_ORIGIN,
    viewport: { width: 375, height: 812 },
    screen: { width: 375, height: 812 },
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL,
    serviceWorkers: 'block',
    actionTimeout: 8_000,
  },
  // One after another: the second server uses the build of the first.
  webServer: [
    server(FAMILY_ON_ORIGIN, '1', 'npm run build && '),
    server(FAMILY_OFF_ORIGIN, '0'),
  ],
});
