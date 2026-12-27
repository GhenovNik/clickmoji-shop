// @vitest-environment node
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// AGE-2098, INV-2: Next prints the whole error that a page or a route does not catch.

const MARKER = 'synthetic-text-of-a-row';
const refuse = vi.hoisted(() => async () => {
  throw Object.assign(new Error('synthetic-text-of-a-row'), { code: 'P2010' });
});
vi.mock('@/lib/admin-page', () => ({ readAdminPageAccess: async () => ({ status: 'owner' }) }));
vi.mock('@/lib/funnel-analytics', () => ({ getFunnelReport: refuse }));
vi.mock('@/lib/services/image-locale-report', () => ({ readImageLocaleReport: refuse }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: refuse } } }));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: 'u1' } }) }));
vi.mock('next-intl/server', () => ({ getLocale: async () => 'ru', getTranslations: vi.fn() }));

const written: string[] = [];
beforeEach(() => {
  written.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...parts) => {
    written.push(inspect(parts, { depth: Infinity, showHidden: true }));
  });
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ['the funnel', async () => (await import('./funnel/page')).default()],
  ['the languages of pictures', async () => (await import('./image-locales/page')).default()],
  ['requireUser()', async () => (await import('@/lib/auth-guards')).requireUser()],
])('%s: the class and the code in the log, nothing of the row outside', async (_name, open) => {
  const thrown = await open().then(
    () => 'nothing was thrown',
    (error: unknown) => inspect(error, { depth: Infinity, showHidden: true })
  );
  expect(thrown).toContain('Error: ');
  expect(thrown).not.toContain(MARKER);
  expect(written).toHaveLength(1);
  expect(written[0]).toContain('P2010');
  expect(written[0]).not.toContain(MARKER);
});
