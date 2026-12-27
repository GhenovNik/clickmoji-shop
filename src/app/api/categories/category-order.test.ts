// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-1897 (findings 17 and 18). The fake table checks the unique columns after every single row,
// in array order, the way PostgreSQL checks an immediate unique index in physical row order.

type Row = { id: string; name: string; nameEn: string; order: number };
type OrderWhere = { gte?: number; lt?: number };
type OrderData = { increment?: number; decrement?: number };

const state = vi.hoisted(() => ({ rows: [] as Row[], log: [] as string[] }));

vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'admin-1', role: 'ADMIN' } } }),
}));

vi.mock('@/lib/prisma', () => {
  function write(row: Row, data: Partial<Row>) {
    const next = { ...row, ...data };
    const others = state.rows.filter(({ id }) => id !== row.id);
    if (others.some(({ name, order }) => name === next.name || order === next.order))
      throw new Error('Unique constraint failed');
    Object.assign(row, data);
    return { ...row };
  }
  const matches = (row: Row, where: { order?: number | OrderWhere; id?: { not: string } } = {}) => {
    const { order, id } = where;
    if (id && row.id === id.not) return false;
    if (order === undefined) return true;
    if (typeof order === 'number') return row.order === order;
    return row.order >= (order.gte ?? -Infinity) && row.order < (order.lt ?? Infinity);
  };
  const client = {
    $executeRaw: async (strings: TemplateStringsArray, ...values: number[]) => {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim();
      state.log.push(sql);
      if (/^LOCK TABLE categories/.test(sql)) return 0;
      if (!/^UPDATE categories SET "order" = "order" \+ 1 WHERE "order" >= \?$/.test(sql))
        throw new Error(`Unexpected statement: ${sql}`);
      for (const row of state.rows.filter(({ order }) => order >= values[0]!))
        write(row, { order: row.order + 1 });
      return 0;
    },
    category: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        state.log.push('read');
        return structuredClone(state.rows.find(({ id }) => id === where.id) ?? null);
      },
      findFirst: async ({ where }: { where: Parameters<typeof matches>[1] }) => {
        state.log.push('read');
        return structuredClone(state.rows.find((row) => matches(row, where)) ?? null);
      },
      findMany: async () => {
        state.log.push('read');
        return structuredClone(state.rows);
      },
      aggregate: async () => {
        const orders = state.rows.map(({ order }) => order);
        return { _min: { order: Math.min(...orders) }, _max: { order: Math.max(...orders) } };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const row = state.rows.find(({ id }) => id === where.id);
        if (!row) throw new Error('Record not found');
        return write(row, data);
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { order: OrderWhere };
        data: { order: OrderData };
      }) => {
        for (const row of state.rows.filter((candidate) => matches(candidate, where))) {
          const step = (data.order.increment ?? 0) - (data.order.decrement ?? 0);
          write(row, { order: row.order + step });
        }
      },
      create: async ({ data }: { data: Omit<Row, 'id'> }) => {
        const row = { id: 'new', name: data.name, nameEn: data.nameEn, order: Number.NaN };
        write(row, data);
        state.rows.push(row);
        return row;
      },
    },
  };
  return {
    prisma: {
      ...client,
      $transaction: async (work: (tx: typeof client) => Promise<unknown>) => {
        const before = structuredClone(state.rows);
        try {
          return await work(client);
        } catch (error) {
          state.rows = before;
          throw error;
        }
      },
    },
  };
});

const { POST } = await import('./route');
const { PUT } = await import('./[categoryId]/route');

const json = (method: string, body: unknown) =>
  new Request('http://localhost/api/categories', { method, body: JSON.stringify(body) });
const put = (categoryId: string, body: unknown) =>
  PUT(json('PUT', body), { params: Promise.resolve({ categoryId }) });
const post = (order: number) =>
  POST(json('POST', { name: 'Новая', nameEn: 'New', emoji: '🧺', order }));
const row = (id: string, order: number): Row => ({ id, name: id, nameEn: id, order });
const orders = () => Object.fromEntries(state.rows.map(({ id, order }) => [id, order]));

beforeEach(() => {
  state.rows = [row('a', 1), row('b', 2), row('c', 3)];
  state.log = [];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

it('stores the current picture address on category creation', async () => {
  const res = await POST(
    json('POST', {
      name: 'Фрукты',
      nameEn: 'Fruit',
      order: 4,
      imageUrl: 'https://utfs.io/f/fruit',
    })
  );
  expect(res.status).toBe(200);
  expect(state.rows.at(-1)).toMatchObject({ imageUrl: 'https://3kv5vvupx6.ufs.sh/f/fruit' });
});

describe('PUT /api/categories/:categoryId', () => {
  it('stores the current picture address on update', async () => {
    expect((await put('a', { imageUrl: 'https://utfs.io/f/fruit' })).status).toBe(200);
    expect(state.rows[0]).toMatchObject({ imageUrl: 'https://3kv5vvupx6.ufs.sh/f/fruit' });
  });

  it('leaves the order alone when the name is taken', async () => {
    const before = structuredClone(state.rows);

    expect((await put('a', { order: 2, name: 'c' })).status).toBe(500);

    expect(state.rows).toEqual(before);
  });

  it('swaps two positions and saves the other fields', async () => {
    const response = await put('a', { order: 2, name: 'Фрукты' });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'a', name: 'Фрукты', order: 2 });
    expect(orders()).toEqual({ a: 2, b: 1, c: 3 });
  });

  it('swaps when other categories hold negative positions', async () => {
    state.rows.push(row('d', -1), row('e', -2));

    expect((await put('a', { order: 2 })).status).toBe(200);

    expect(orders()).toEqual({ a: 2, b: 1, c: 3, d: -1, e: -2 });
  });

  it('moves to a free position', async () => {
    expect((await put('a', { order: 9 })).status).toBe(200);
    expect(orders()).toEqual({ a: 9, b: 2, c: 3 });
  });

  it('takes the order lock before it reads a position', async () => {
    await put('a', { order: 2 });
    expect(state.log[0]).toBe('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
  });
});

describe('POST /api/categories', () => {
  it.each([
    ['ascending', ['a', 'b', 'c']],
    ['descending', ['c', 'b', 'a']],
    ['mixed', ['b', 'a', 'c']],
  ])('shifts an occupied position when rows are stored in %s order', async (_name, ids) => {
    state.rows = [...ids.map((id) => row(id, id.charCodeAt(0) - 96)), row('z', 0), row('y', -4)];

    expect((await post(1)).status).toBe(200);

    expect(orders()).toEqual({ new: 1, a: 2, b: 3, c: 4, z: 0, y: -4 });
  });

  it('shifts from a negative position and keeps the gaps', async () => {
    state.rows = [row('a', -3), row('b', -2), row('c', 7), row('d', -5)];

    expect((await post(-3)).status).toBe(200);

    expect(orders()).toEqual({ new: -3, a: -2, b: -1, c: 8, d: -5 });
  });

  it('leaves every category alone when the position is free', async () => {
    expect((await post(4)).status).toBe(200);
    expect(orders()).toEqual({ a: 1, b: 2, c: 3, new: 4 });
  });

  it('takes the order lock before it reads a position', async () => {
    await post(1);
    expect(state.log[0]).toBe('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
  });
});
