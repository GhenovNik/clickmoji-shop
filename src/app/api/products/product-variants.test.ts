// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-1897 (finding 16): the form sends a new variant without an id, so the same body may arrive
// again after a lost answer or a second click. A repeat must find the stored row, not replace it.

type Variant = { id: string; productId: string; name: string; nameEn: string; emoji: string };

const state = vi.hoisted(() => ({
  variants: [] as Variant[],
  // Ids of variants that a shopping list uses.
  used: new Set<string>(),
  // Statements in order: the row lock must come before the variants are read.
  log: [] as string[],
  nextId: 1,
}));

vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'admin-1', role: 'ADMIN' } } }),
}));

vi.mock('@/lib/prisma', () => {
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      state.log.push(strings.join('?'));
      return [{ id: 'p1' }];
    },
    product: {
      update: async () => ({ id: 'p1' }),
      findUnique: async () => ({
        id: 'p1',
        variants: state.variants.filter(({ productId }) => productId === 'p1'),
      }),
    },
    productVariant: {
      findFirst: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.find((id) => state.used.has(id)) ?? null,
      findMany: async ({ where }: { where: { productId: string } }) => {
        state.log.push('read variants');
        return state.variants
          .filter(({ productId }) => productId === where.productId)
          .map((variant) => ({ ...variant }));
      },
      delete: async ({ where }: { where: { id: string } }) => {
        state.variants = state.variants.filter(({ id }) => id !== where.id);
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; productId: string };
        data: Partial<Variant>;
      }) => {
        for (const variant of state.variants) {
          if (variant.id === where.id && variant.productId === where.productId)
            Object.assign(variant, data);
        }
      },
      create: async ({ data }: { data: Omit<Variant, 'id'> }) => {
        state.variants.push({ id: `new-${state.nextId++}`, ...data });
      },
    },
  };
  return { prisma: { $transaction: async (work: (t: typeof tx) => unknown) => work(tx) } };
});

const { PUT } = await import('./[productId]/route');

async function save(variants: unknown[], status = 200) {
  const response = await PUT(
    new Request('http://localhost/api/products/p1', {
      method: 'PUT',
      body: JSON.stringify({ variants }),
    }),
    { params: Promise.resolve({ productId: 'p1' }) }
  );
  expect(response.status).toBe(status);
}
const rows = () => state.variants.map(({ id, name }) => [id, name]);
const gold = { name: 'Голд', nameEn: 'Gold' };
const green = { name: 'Зелёный', nameEn: 'Green' };
const stored = (id: string, names = gold, productId = 'p1') => ({
  id,
  productId,
  emoji: '🫐',
  ...names,
});

beforeEach(() => {
  state.variants = [];
  state.used = new Set();
  state.log = [];
  state.nextId = 1;
});

describe('PUT /api/products/:productId variants', () => {
  it.each([false, true])('keeps a new variant on a repeated save (in a list: %s)', async (used) => {
    await save([gold]);
    const first = rows();
    if (used) state.used.add(first[0]![0]!);

    await save([gold]);

    expect(first).toHaveLength(1);
    expect(rows()).toEqual(first);
  });

  it('keeps two variants with equal names as two rows', async () => {
    await save([gold, gold]);
    const first = rows();
    await save([gold, gold]);

    expect(first).toHaveLength(2);
    expect(rows()).toEqual(first);
  });

  it('does not give a row named by its id to a variant without one, whatever the order', async () => {
    state.variants = [stored('v1')];

    await save([gold, { id: 'v1', ...green }]);

    expect(rows()).toEqual([
      ['v1', 'Зелёный'],
      ['new-1', 'Голд'],
    ]);
    await save([gold, { id: 'v1', ...green }]);
    expect(rows()).toHaveLength(2);
  });

  it.each([false, true])(
    'keeps a variant removed and added again by name in one save (in a list: %s)',
    async (used) => {
      const picture = { imageUrl: 'https://utfs.io/f/gold' };
      state.variants = [{ ...stored('v1'), ...picture }, stored('v2', green)];
      if (used) state.used.add('v1');

      await save([{ id: 'v2', ...green }, gold]);

      expect(state.variants).toEqual([{ ...stored('v1'), ...picture }, stored('v2', green)]);
    }
  );

  it('matches only on both names and only inside the product', async () => {
    state.variants = [stored('v1', { name: 'Голд', nameEn: 'Golden' }), stored('x', gold, 'p2')];

    await save([gold]);

    expect(rows()).toEqual([
      ['x', 'Голд'],
      ['new-1', 'Голд'],
    ]);
  });

  it('refuses the entire omission if a list uses even one removed variant', async () => {
    state.variants = [stored('v1'), stored('v2', green)];
    state.used.add('v2');

    const before = rows();
    await save([], 409);
    expect(rows()).toEqual(before);
  });

  it('never writes the stored emoji of an existing variant', async () => {
    state.variants = [stored('v1'), stored('v2', green)];

    await save([
      { ...gold, emoji: '🥕' },
      { id: 'v2', name: 'Лайм', nameEn: 'Lime', emoji: '🥕' },
    ]);

    expect(state.variants).toEqual([stored('v1'), stored('v2', { name: 'Лайм', nameEn: 'Lime' })]);
  });

  it('locks the product before it reads the variants, even when only they are sent', async () => {
    await save([gold]);

    expect(state.log[0]).toMatch(/FROM products p WHERE p\.id = \? AND [\s\S]*FOR UPDATE/);
    expect(state.log.indexOf('read variants')).toBeGreaterThan(0);
  });
});
