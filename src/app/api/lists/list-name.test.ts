// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The name of a list is checked before any write, also before another list loses `isActive`.

type List = { id: string; userId: string; name: string; isActive: boolean };
const store = vi.hoisted(() => ({ lists: [] as List[], writes: [] as string[] }));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: 'u', role: 'USER' } } }),
}));
vi.mock('@/lib/funnel', () => ({
  getGuestIdFromRequest: () => null,
  recordFunnelEvent: async () => void store.writes.push('funnel'),
}));
vi.mock('@/lib/prisma', () => {
  const list = {
    findFirst: async ({ where }: { where: { id: string } }) =>
      store.lists.find((row) => row.id === where.id) ?? null,
    updateMany: async () => {
      store.writes.push('updateMany');
      for (const row of store.lists) row.isActive = false;
    },
    create: async ({ data }: { data: Omit<List, 'id'> }) => {
      store.writes.push('create');
      const row = { id: 'new', ...data };
      store.lists.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<List> }) => {
      store.writes.push('update');
      return Object.assign(
        store.lists.find((row) => row.id === where.id)!,
        data
      );
    },
  };
  return {
    prisma: { list, $transaction: (run: (tx: object) => unknown) => run({ list }) },
  };
});

const { POST } = await import('./route');
const { PUT } = await import('./[listId]/route');

const request = (method: string, body: object, locale: string) =>
  new Request('http://localhost/api/lists', {
    method,
    headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
    body: JSON.stringify(body),
  });
const send = {
  POST: (body: object, locale = 'ru') => POST(request('POST', body, locale)),
  PUT: (body: object, locale = 'ru') =>
    PUT(request('PUT', body, locale), { params: Promise.resolve({ listId: 'b' }) }),
};

const start = () => [
  { id: 'a', userId: 'u', name: 'Основной', isActive: true },
  { id: 'b', userId: 'u', name: 'Дача', isActive: false },
];
beforeEach(() => {
  store.lists = start();
  store.writes = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe.each(['POST', 'PUT'] as const)('%s of a list', (method) => {
  it.each([
    ['spaces', '   '],
    ['nothing', ''],
    ['a number', 7],
    ['null', null],
    ['an object', { trim: 1 }],
  ])('refuses %s without a write', async (_what, name) => {
    const response = await send[method]({ name, isActive: true });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Введите название списка' });
    expect(store.writes).toEqual([]);
    expect(store.lists).toEqual(start());
  });

  it.each([101, 501])('refuses %i characters without a write', async (length) => {
    const response = await send[method]({ name: 'я'.repeat(length), isActive: true });

    expect(response.status).toBe(400);
    expect(store.writes).toEqual([]);
    expect(store.lists).toEqual(start());
  });

  it.each([
    ['ru', 'Название списка слишком длинное: не больше 100 символов'],
    ['en', 'The list name is too long: 100 characters at most'],
    ['es', 'El nombre de la lista es demasiado largo: 100 caracteres como máximo'],
  ])('names the limit in the language of the request (%s)', async (locale, error) => {
    const response = await send[method]({ name: 'я'.repeat(101) }, locale);
    expect(await response.json()).toEqual({ error });
  });

  it('counts the characters after trimming and accepts 100', async () => {
    const name = 'я'.repeat(100);
    const response = await send[method]({ name: `  ${name}\n` });

    expect(response.status).toBe(200);
    expect((await response.json()).name).toBe(name);
  });
});

it('a PUT without a name changes only what it names', async () => {
  const response = await send.PUT({ isActive: true });

  expect(response.status).toBe(200);
  expect(store.lists).toEqual([
    { id: 'a', userId: 'u', name: 'Основной', isActive: false },
    { id: 'b', userId: 'u', name: 'Дача', isActive: true },
  ]);
});
