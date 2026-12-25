// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { photoPath } from '@/lib/avatars';
import { familyRoute } from './http';

vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: 'anna', isGuest: false } } }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('writes down a failed request without the text of the error, which can quote a photo', async () => {
  vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const image = photoPath('t'.repeat(43));
  const failure = Object.assign(new TypeError(`Failing row contains (anna, ${image})`), {
    code: '23514',
  });
  const response = await familyRoute(new Request('http://localhost/api/family'), async () => {
    throw failure;
  });
  expect([response.status, (await response.json()).code]).toEqual([500, 'FAMILY_FAILED']);
  expect(log.mock.calls).toEqual([
    ['Family request failed:', { errorName: 'TypeError', code: '23514' }],
  ]);
});
