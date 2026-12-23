import { defineConfig, devices } from '@playwright/test';
import { PHONE } from './scripts/lib/shopper-journey/plan.mjs';
import { journey } from './tests/shopper-journey/journey';

// The shopper's pass of AGE-2024. Only `npm run shopper-journey` starts it: that command makes the
// database, the build and the server, and passes their addresses in SHOPPER_JOURNEY. There is no
// webServer here, and nothing of the sign-in bypass of the ordinary configuration.
export default defineConfig({
  testDir: './tests/shopper-journey',
  testMatch: 'journey.spec.ts',
  outputDir: journey.scratch,
  workers: 1,
  retries: 0,
  // The command limits the whole walk; this only ends a scenario that hangs between two steps.
  timeout: 240_000,
  expect: { timeout: 15_000 },
  reporter: 'line',
  use: {
    ...devices['Pixel 5'],
    baseURL: journey.origin,
    viewport: { width: PHONE.width, height: PHONE.height },
    screen: { width: PHONE.width, height: PHONE.height },
    deviceScaleFactor: PHONE.scale,
    locale: 'ru-RU',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    // A service worker could fetch past the request checks of the page.
    serviceWorkers: 'block',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: {
      args: [
        // Recorded frames have real phone pixels only when the screen itself is that dense.
        `--force-device-scale-factor=${PHONE.scale}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    },
  },
});
