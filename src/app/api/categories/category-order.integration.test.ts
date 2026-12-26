// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// AGE-1897 (findings 17 and 18): category positions under the real immediate unique index, with
// real rollback and real locks. Opt-in: set INTEGRATION_DATABASE_URL to a disposable, migrated
// database.

const url = process.env.INTEGRATION_DATABASE_URL;

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});
vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'admin', role: 'ADMIN' } } }),
}));

describe.skipIf(!url)('category order on PostgreSQL', () => {
  let db: PrismaClient;
  // Set above every stored position, because an insert moves each category from its position up.
  let base: number;
  // Below every stored position.
  let negative: number;
  const tag = Math.random().toString(36).slice(2, 10);
  const name = (id: string) => `${id}-${tag}`;

  const add = (id: string, order: number) =>
    db.category.create({
      data: { id: name(id), name: name(id), nameEn: name(id), emoji: '🧺', order },
    });
  async function state() {
    const rows = await db.category.findMany({ where: { name: { endsWith: tag } } });
    return Object.fromEntries(rows.map((row) => [row.name.split('-')[0], row.order - base]));
  }
  const request = (method: string, body: unknown) =>
    new Request('http://localhost/api/categories', { method, body: JSON.stringify(body) });
  async function post(id: string, order: number) {
    const foreign = await db.category.findFirst({
      where: { order: { gte: order }, NOT: { name: { endsWith: tag } } },
    });
    if (foreign)
      throw new Error(`Refusing to insert at ${order}: it would move a foreign category`);
    const { POST } = await import('./route');
    return POST(request('POST', { name: name(id), nameEn: name(id), emoji: '🧺', order }));
  }
  async function put(id: string, body: unknown) {
    const { PUT } = await import('./[categoryId]/route');
    return PUT(request('PUT', body), { params: Promise.resolve({ categoryId: name(id) }) });
  }

  /** Runs `start` while another transaction has an uncommitted category, then commits that one. */
  async function afterUncommitted<T>(id: string, order: number, start: () => Promise<T>) {
    let pending!: Promise<T>;
    await db.$transaction(
      async (tx) => {
        await tx.category.create({
          data: { id: name(id), name: name(id), nameEn: name(id), emoji: '🧺', order },
        });
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        pending = start();
        // Attached now, so a failure is not reported as unhandled while the loop still waits.
        pending.catch(() => undefined);
        await vi.waitFor(
          async () => {
            const blocked = await db.$queryRaw<unknown[]>`
              SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`;
            expect(blocked.length).toBeGreaterThan(0);
          },
          { timeout: 3000, interval: 20 }
        );
        const { GET } = await import('./route');
        // Catalog reads go on while an order change waits.
        expect((await GET()).status).toBe(200);
      },
      { timeout: 10_000 }
    );
    return pending;
  }

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    vi.stubEnv('INTEGRATION_DATABASE_URL', await createDatabase(url));
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    const { _min, _max } = await db.category.aggregate({
      _min: { order: true },
      _max: { order: true },
    });
    base = Math.max(2_000_000, (_max.order ?? 0) + 1_000) + Math.floor(Math.random() * 1_000_000);
    negative = Math.min(0, _min.order ?? 0) - 7;
  });
  beforeEach(async () => {
    await db.category.deleteMany({ where: { name: { endsWith: tag } } });
  });
  afterAll(async () => {
    await cleanUp({
      category: () => db?.category.deleteMany({ where: { name: { endsWith: tag } } }),
      db: () => db?.$disconnect(),
    });
  });

  it('keeps both orders and names when the position and the name are taken', async () => {
    await add('a', base + 1);
    await add('b', base + 2);
    await add('c', base + 3);

    const response = await put('a', { order: base + 2, name: name('c') });

    expect(response.status).toBe(500);
    expect(await state()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('swaps positions while another category holds a negative one', async () => {
    await add('a', base + 1);
    await add('b', base + 2);
    // A category of somebody else on -1 serves as well as our own; it is only read.
    const holder = () => db.category.findUnique({ where: { order: -1 } });
    if (!(await holder())) await add('n', -1);
    const before = await holder();
    expect(before).not.toBeNull();

    expect((await put('a', { order: base + 2 })).status).toBe(200);

    expect(await state()).toMatchObject({ a: 2, b: 1 });
    expect(await holder()).toEqual(before);
  });

  it.each([
    ['1, 2', ['a', 'b']],
    ['2, 1', ['b', 'a']],
  ])('inserts at a taken position when rows were stored as %s', async (_order, ids) => {
    await add('low', base);
    await add('n', negative);
    for (const id of ids) await add(id, base + (id === 'a' ? 1 : 2));
    const before = await state();

    expect((await post('new', base + 1)).status).toBe(200);

    expect(await state()).toEqual({ ...before, new: 1, a: 2, b: 3 });
  });

  it('sees a category that another request has just put on the same position', async () => {
    await add('b', base + 2);

    const response = await afterUncommitted('a', base + 1, () => post('new', base + 1));

    expect(response.status).toBe(200);
    expect(await state()).toEqual({ new: 1, a: 2, b: 3 });
  });

  it('swaps with a category that another request has just put on the position', async () => {
    await add('b', base + 2);

    const response = await afterUncommitted('a', base + 1, () => put('b', { order: base + 1 }));

    expect(response.status).toBe(200);
    expect(await state()).toEqual({ a: 2, b: 1 });
  });
});
