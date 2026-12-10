import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4138';
const providerURL = 'http://127.0.0.1:4139';
const databaseUrl = process.env.GOOGLE_LINK_FIXTURE_DATABASE_URL;
if (!databaseUrl) throw new Error('Set GOOGLE_LINK_FIXTURE_DATABASE_URL for the recovery fixture');
const database = new URL(databaseUrl);
if (
  database.protocol !== 'postgresql:' ||
  database.hostname !== '127.0.0.1' ||
  database.username !== 'fixture' ||
  database.pathname !== '/age1895_fixture' ||
  !database.port ||
  database.password ||
  database.search ||
  database.hash
) {
  throw new Error('Provide a disposable loopback PostgreSQL database named age1895_fixture');
}

export default defineConfig({
  testDir: './tests/e2e-google-link',
  timeout: 45_000,
  workers: 1,
  use: { baseURL, locale: 'ru-RU', channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL },
  webServer: {
    url: baseURL,
    timeout: 60_000,
    reuseExistingServer: false,
    command: 'node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 4138',
    env: {
      DATABASE_URL: database.href,
      NEXTAUTH_URL: baseURL,
      AUTH_URL: baseURL,
      AUTH_SECRET: 'local-google-link-fixture-secret',
      GOOGLE_CLIENT_ID: 'local-google-link-client',
      GOOGLE_CLIENT_SECRET: 'local-google-link-provider-fixture',
      RESEND_API_KEY: 're_local_fixture',
      RESEND_FROM_EMAIL: 'no-reply@example.test',
      RESEND_BASE_URL: providerURL,
      AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
      PLAYWRIGHT_AUTH_BYPASS: '0',
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_OPTIONS: '--require=./tests/e2e-google-link/local-discovery.cjs',
    },
  },
});
