// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// Only the reading of the cookie is replaced: the guard, the route and the database are real.
const session = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: session.auth }));

const url = process.env.INTEGRATION_DATABASE_URL;

describe.skipIf(!url)('PATCH /api/account on PostgreSQL', () => {
  const run = randomUUID();
  const ids = { alice: `alice-${run}`, bob: `bob-${run}`, guest: `guest-${run}` };
  let db: PrismaClient;
  const created: string[] = [];
  let PATCH: (request: Request) => Promise<Response>;

  const rows = () =>
    db.user.findMany({ where: { id: { in: Object.values(ids) } }, orderBy: { id: 'asc' } });
  const signIn = (id: string, isGuest = false) =>
    session.auth.mockResolvedValue({
      user: { id, isGuest },
      sessionIssuedAt: Math.floor(Date.now() / 1000) + 1,
    });
  const patch = (body: unknown) =>
    PATCH(
      new Request('http://localhost/api/account', { method: 'PATCH', body: JSON.stringify(body) })
    );

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url!);
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    ({ PATCH } = await import('./route'));
  });

  beforeEach(async () => {
    await db.user.deleteMany({ where: { id: { in: created } } });
    created.length = 0;
    await db.user.createMany({
      data: [
        { id: ids.alice, email: `${ids.alice}@example.test`, name: 'Alice' },
        { id: ids.bob, email: `${ids.bob}@example.test`, name: 'Bob' },
        { id: ids.guest, email: `${ids.guest}@guest.clickmoji.invalid`, isGuest: true },
      ],
    });
    created.push(...Object.values(ids));
  });

  afterAll(async () => {
    await cleanUp({
      user: () => db?.user.deleteMany({ where: { id: { in: created } } }),
      db: () => db?.$disconnect(),
      environment: () => vi.unstubAllEnvs(),
    });
  });

  it('changes the name of the caller and no other column or row', async () => {
    const before = await rows();
    signIn(ids.alice);
    const res = await patch({ name: ' Алиса 🍎 ', id: ids.bob, email: 'x@x.test', role: 'ADMIN' });

    expect(res.status).toBe(200);
    const updatedAt = expect.any(Date);
    expect(await rows()).toEqual(
      before.map((row) => (row.id === ids.alice ? { ...row, name: 'Алиса 🍎', updatedAt } : row))
    );
  });

  it.each([
    ['a guest', () => signIn(ids.guest, true), { name: 'Eve' }, 403],
    ['a guest whose session is out of date', () => signIn(ids.guest), { name: 'Eve' }, 403],
    ['a signed-out caller', () => session.auth.mockResolvedValue(null), { name: 'Eve' }, 401],
    ['a blank name', () => signIn(ids.alice), { name: '  ' }, 400],
    ['81 characters', () => signIn(ids.alice), { name: 'a'.repeat(81) }, 400],
    ['a NUL character', () => signIn(ids.alice), { name: 'a\u0000b' }, 400],
  ])('refuses %s and leaves every row as it was', async (_title, arrange, body, status) => {
    const before = await rows();
    arrange();
    expect((await patch(body)).status).toBe(status);
    // The guard notes the activity of a guest; that is not a change of the profile.
    const profile = (list: Awaited<ReturnType<typeof rows>>) =>
      list.map(({ id, name, email, role, isGuest }) => ({ id, name, email, role, isGuest }));
    expect(profile(await rows())).toEqual(profile(before));
  });
});
