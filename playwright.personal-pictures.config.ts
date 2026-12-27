import { defineConfig, devices } from '@playwright/test';
import { disposableDatabaseUrl } from './tests/e2e/fixtures/family-db';
import {
  ADMIN_ONLY,
  FAKE_GOOGLE_ORIGIN,
  OFF,
  ON,
  OTHER_VALUE,
  PICTURES_DB_ENV,
} from './tests/e2e/fixtures/personal-pictures-servers';

// The screens of personal pictures with real servers, a real database and a fake Google (AGE-2098).
// The database is a disposable, migrated one on this machine:
//   PERSONAL_PICTURES_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<name>_test \
//     npx playwright test --config playwright.personal-pictures.config.ts
// The ordinary configuration has no database and skips this file. The fake Google needs no code of
// the application: GOOGLE_GEMINI_BASE_URL is read by Google's own SDK, as in the family run.
const databaseUrl = disposableDatabaseUrl(PICTURES_DB_ENV, process.env[PICTURES_DB_ENV]);

const server = (origin: string, switchValue: string, before = '') => ({
  command: `${before}npm run start -- --hostname 127.0.0.1 --port ${new URL(origin).port}`,
  url: `${origin}/api/auth/csrf`,
  reuseExistingServer: Boolean(process.env.PERSONAL_PICTURES_E2E_REUSE_SERVER),
  timeout: 300_000,
  env: {
    DATABASE_URL: databaseUrl,
    // Empty is the same as absent: everything but `1` and `admin` is off.
    PERSONAL_EMOJI_ENABLED: switchValue,
    PERSONAL_EMOJI_ATTEMPTS_PER_MONTH: '3',
    // The whole run draws in one database and one month, and Google is a fake: the money of the
    // month must not end in the middle of it. The limit of attempts above is what the tests reach.
    PERSONAL_EMOJI_MONTHLY_BUDGET_USD: '500',
    AI_MONTHLY_BUDGET_USD: '1000',
    AUTH_SECRET: 'age-2098-local-only',
    NEXTAUTH_SECRET: 'age-2098-local-only',
    AUTH_URL: origin,
    NEXTAUTH_URL: origin,
    // Neither a shared limiter, nor a mail, nor a real AI provider may be reached from here.
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    RESEND_API_KEY: '',
    OPENAI_API_KEY: '',
    GOOGLE_GENAI_API_KEY: 'local-only',
    GEMINI_API_KEY: '',
    GOOGLE_GEMINI_BASE_URL: FAKE_GOOGLE_ORIGIN,
    NEXT_TELEMETRY_DISABLED: '1',
  },
});

// With PERSONAL_PICTURES_E2E_BUILT the application is built already, for a run of a few tests.
const built = process.env.PERSONAL_PICTURES_E2E_BUILT ? '' : 'npm run build && ';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'personal-pictures.spec.ts',
  outputDir: process.env.PERSONAL_PICTURES_E2E_OUTPUT ?? 'test-results/personal-pictures',
  // One fake Google, on one port, and one database.
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    ...devices['Pixel 5'],
    baseURL: ON,
    viewport: { width: 375, height: 812 },
    screen: { width: 375, height: 812 },
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL,
    serviceWorkers: 'block',
    actionTimeout: 10_000,
  },
  // One after another: the others use the build of the first.
  webServer: [
    server(ON, '1', built),
    server(OFF, ''),
    server(ADMIN_ONLY, 'admin'),
    server(OTHER_VALUE, 'yes'),
  ],
});
