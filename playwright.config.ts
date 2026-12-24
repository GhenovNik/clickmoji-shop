import { defineConfig, devices } from '@playwright/test';
import {
  MODAL_FOOTER_ADMIN,
  MODAL_FOOTER_AUTH_SECRET,
  MODAL_FOOTER_DB_ENV,
  MODAL_FOOTER_UNREACHABLE_DATABASE_URL,
  modalFooterDatabaseUrl,
} from './tests/e2e/fixtures/modal-footer-db-config';

const chromiumChannel = process.env.PLAYWRIGHT_CHROMIUM_CHANNEL;
const port = Number(process.env.PLAYWRIGHT_PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PLAYWRIGHT_PORT must be a valid TCP port');
}
const baseURL = `http://localhost:${port}`;
// Validated at config load, before any server or database connection. Only the loopback
// fixture database is accepted; a set but unsafe value stops the run here.
const modalFooterDatabase = modalFooterDatabaseUrl(process.env[MODAL_FOOTER_DB_ENV]);

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/fixtures/modal-footer-global-setup.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL,
    trace: 'on-first-retry',
    // The specs assert the Russian UI; English is covered in tests/e2e/language.spec.ts.
    locale: 'ru-RU',
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(chromiumChannel ? { channel: chromiumChannel } : {}),
      },
    },
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] },
    },
    {
      name: 'modal-webkit',
      testMatch: 'modal-footer.spec.ts',
      use: { browserName: 'webkit' },
    },
    {
      name: 'picture-webkit',
      testMatch: 'picture-import.spec.ts',
      use: { browserName: 'webkit' },
    },
  ],

  webServer: {
    timeout: 180_000,
    // Public local-only fixture values: admin UI is exercised via signed NextAuth
    // cookies, while every API request is mocked. Never use application credentials.
    // The fixture database is the validated loopback one or, when unset, a closed port.
    env: {
      AUTH_SECRET: MODAL_FOOTER_AUTH_SECRET,
      AUTH_URL: baseURL,
      NEXTAUTH_URL: baseURL,
      NEXTAUTH_SECRET: MODAL_FOOTER_AUTH_SECRET,
      DATABASE_URL: modalFooterDatabase ?? MODAL_FOOTER_UNREACHABLE_DATABASE_URL,
      // AGE-2094: administration is owner-only; the owner is the synthetic fixture admin row.
      ADMIN_OWNER_ID: MODAL_FOOTER_ADMIN.id,
      // AGE-2111: the build reads it. The share sheet must give out the origin alone.
      NEXT_PUBLIC_APP_URL: 'https://clickmoji-shop.vercel.app/lists/private?token=fixture#part',
    },
    command:
      `npm run build && PLAYWRIGHT_AUTH_BYPASS=1 PLAYWRIGHT_AUTH_BYPASS_TOKEN=e2e-auth-bypass npm run start -- --hostname localhost --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
  },
});
