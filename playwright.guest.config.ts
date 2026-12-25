import { defineConfig, devices } from '@playwright/test';
import { disposableDatabaseUrl } from './tests/e2e/fixtures/family-db';
import {
  GUEST_DB_ENV,
  GUEST_PROVIDER_ORIGIN,
  LETTER_ORIGIN,
  PLAIN_ORIGIN,
} from './tests/e2e/fixtures/guest-servers';

// The path of a guest with real servers, a real database and local letters and Google (AGE-2113,
// AC-3, AC-5 to AC-8). The database is a disposable, migrated one on this machine:
//   GUEST_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<name>_test \
//     npx playwright test --config playwright.guest.config.ts
// The ordinary configuration has no database and skips this file.
const databaseUrl = disposableDatabaseUrl(GUEST_DB_ENV, process.env[GUEST_DB_ENV]);
const reuseExistingServer = Boolean(process.env.GUEST_E2E_REUSE_SERVER);

const server = (origin: string, letters: boolean, before = '') => ({
  command: `${before}npm run start -- --hostname localhost --port ${new URL(origin).port}`,
  url: `${origin}/api/auth/csrf`,
  reuseExistingServer,
  timeout: 300_000,
  env: {
    DATABASE_URL: databaseUrl,
    FAMILY_LISTS_ENABLED: letters ? '0' : '1',
    AUTH_REQUIRE_EMAIL_VERIFICATION: String(letters),
    AUTH_SECRET: 'age-2113-local-only',
    NEXTAUTH_SECRET: 'age-2113-local-only',
    AUTH_URL: origin,
    NEXTAUTH_URL: origin,
    GOOGLE_CLIENT_ID: 'local-guest-client',
    GOOGLE_CLIENT_SECRET: 'local-guest-provider-fixture',
    RESEND_API_KEY: 're_local_fixture',
    RESEND_FROM_EMAIL: 'no-reply@example.test',
    RESEND_BASE_URL: GUEST_PROVIDER_ORIGIN,
    // Neither a shared limiter nor an AI provider may be reached from here.
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    OPENAI_API_KEY: '',
    GOOGLE_GENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    NEXT_TELEMETRY_DISABLED: '1',
    NODE_OPTIONS: '--require=./tests/e2e-google-link/local-discovery.cjs',
  },
});

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'guest.spec.ts',
  outputDir: process.env.GUEST_E2E_OUTPUT ?? 'test-results/guest',
  fullyParallel: true,
  workers: 3,
  retries: 0,
  timeout: process.env.GUEST_E2E_VIDEO ? 180_000 : 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: {
    ...devices['Pixel 5'],
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL,
    actionTimeout: 8_000,
    // A recording is for a person: slow enough to read the screens.
    launchOptions: { slowMo: process.env.GUEST_E2E_VIDEO ? 700 : 0 },
  },
  // One after another: the second application server uses the build of the first.
  webServer: [
    {
      command: 'node tests/e2e/fixtures/guest-provider.cjs',
      url: GUEST_PROVIDER_ORIGIN,
      reuseExistingServer,
    },
    server(PLAIN_ORIGIN, false, 'npm run build && '),
    server(LETTER_ORIGIN, true),
  ],
});
