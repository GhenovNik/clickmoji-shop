// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { DELETE, PUT } from './route';

const update = vi.hoisted(() => vi.fn(async () => ({ id: 'other', image: null })));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { update } } }));
vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'owner' } } }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const params = (userId: string) => ({ params: Promise.resolve({ userId }) });
const change = (locale: string) =>
  new Request('http://localhost/api/users/owner', {
    method: 'PUT',
    headers: { 'accept-language': locale },
    body: JSON.stringify({ role: 'USER', name: 'Changed' }),
  });

it.each([
  ['ru', /передайте/i],
  ['en', /transfer/i],
  ['es', /transfiere/i],
] as const)('explains owner protection in %s before any update or deletion', async (locale, text) => {
  vi.stubEnv('ADMIN_OWNER_ID', ' owner ');
  const response = await PUT(change(locale), params('owner'));
  const removal = await DELETE(
    new Request('http://localhost/api/users/owner', {
      method: 'DELETE',
      headers: { 'accept-language': locale },
    }),
    params('owner')
  );
  for (const result of [response, removal]) {
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: expect.stringMatching(text) });
  }
  expect(update).not.toHaveBeenCalled();
});

it('allows changing another administrator', async () => {
  vi.stubEnv('ADMIN_OWNER_ID', 'owner');
  expect((await PUT(change('en'), params('other'))).status).toBe(200);
  expect(update).toHaveBeenCalledOnce();
});
