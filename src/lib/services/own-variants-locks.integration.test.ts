// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { as, familyApi, openFamilyDatabase, request, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import { applyCatalogCleanup } from './catalog-cleanup';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

const PAUSE = 1980;
const NEW = 'Новый';
type Answer = { status: number; body: any };

// AC-4 of AGE-1980: two connections, each pair in both orders. The one that goes first is held at
// its write, when it has all its locks and has decided; the other one starts only then.
describe.skipIf(!url)('two writes that meet at a variant', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  let gate: pg.Client;
  /** The table whose writes are held, once the server has confirmed the trigger. */
  let paused: string | null = null;
  const pause = async (table: 'product_variants' | 'users', event: string) => {
    await gate.query(`CREATE TRIGGER zz_pause BEFORE ${event} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION zz_pause()`);
    paused = table;
    await gate.query(`SELECT pg_advisory_lock(${PAUSE})`);
  };
  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
    gate = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await gate.connect();
    await gate.query(`CREATE FUNCTION zz_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(${PAUSE}); RETURN coalesce(NEW, OLD); END $$`);
  });
  afterAll(() =>
    database.remove({ 'the gate': () => gate?.end(), 'the client': () => h?.db.$disconnect() })
  );
  beforeEach(async () => {
    await h.seedPeople();
    await h.db.productVariant.create({
      data: {
        id: 'mine',
        productId: 'apple',
        name: 'Мой',
        nameEn: 'Мой',
        emoji: '',
        createdById: 'anna',
      },
    });
    await h.db.list.create({
      data: {
        id: 'list',
        name: 'Мой',
        userId: 'anna',
        items: { create: { id: 'item', productId: 'apple', variantId: 'mine' } },
      },
    });
  });
  afterEach(async () => {
    await gate.query('SELECT pg_advisory_unlock_all()');
    if (paused) await gate.query(`DROP TRIGGER zz_pause ON ${paused}`);
    paused = null;
  });

  // ---- The two sides ----
  const own = async (
    method: 'POST' | 'PATCH' | 'DELETE',
    body?: object,
    productId = 'apple',
    id = 'anna'
  ): Promise<Answer> => {
    const { POST } = await import('@/app/api/products/[productId]/variants/route');
    const one = await import('@/app/api/products/[productId]/variants/[variantId]/route');
    const params = Promise.resolve({ productId, variantId: 'mine' });
    const response = await as(id, () =>
      method === 'POST'
        ? POST(request(method, body), { params: Promise.resolve({ productId }) })
        : one[method](request(method, body), { params })
    );
    return { status: response.status, body: await response.json() };
  };
  const OWN = {
    create: (productId?: string) => own('POST', { name: NEW }, productId),
    rename: (productId?: string) => own('PATCH', { name: NEW }, productId),
    delete: (productId?: string) => own('DELETE', undefined, productId),
  };
  type OwnWrite = keyof typeof OWN;
  const WRITES = Object.keys(OWN) as OwnWrite[];

  const editor = async (): Promise<Answer> => {
    const { PUT } = await import('@/app/api/products/[productId]/route');
    const body = {
      variants: [
        { id: 'gala', name: 'Гала', nameEn: 'Gala' },
        { name: NEW, nameEn: NEW },
      ],
    };
    const response = await as('admin', () =>
      PUT(request('PUT', body), { params: Promise.resolve({ productId: 'apple' }) })
    );
    return { status: response.status, body: await response.json() };
  };
  const inTransaction = (run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    h.db.$transaction(run, { timeout: 20_000, isolationLevel: 'ReadCommitted' });
  const merge = (tx: Prisma.TransactionClient) =>
    applyCatalogCleanup(
      tx,
      {
        merges: [
          { keep: { name: 'Груша', nameEn: 'Pear' }, drop: { name: 'Яблоко', nameEn: 'Apple' } },
        ],
        variants: [],
        moves: [],
        renames: [],
      },
      () => {}
    );
  // db-transfer.ts runs as a program, so its lock is taken from its source and its question asked
  // here; own-variants-tools.integration.test.ts runs the program itself.
  const replacementLock = readFileSync(join(process.cwd(), 'scripts/db-transfer.ts'), 'utf8').match(
    /LOCK TABLE categories[^`]+/
  )![0];
  const replacement = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRawUnsafe(replacementLock);
    const used = await tx.product.count({
      where: { id: 'apple', variants: { some: { createdById: { not: null } } } },
    });
    if (used > 0) throw new Error('refused');
    await tx.product.deleteMany({ where: { id: 'apple' } });
  };
  const deletion = () => familyApi('anna').deleteAccount();

  // ---- The meeting ----
  const waiting = async (count: number | (() => number)) => h.waitForLocks(count);
  /** Holds `first` at its write to the table, starts `second`, and lets go when that one waits. */
  async function meet<A, B>(
    table: 'product_variants' | 'users',
    first: () => Promise<A>,
    second: () => Promise<B>
  ): Promise<[A, B]> {
    await pause(table, 'INSERT OR UPDATE OR DELETE');
    const one = first();
    one.catch(() => {});
    await waiting(1);
    let open = 1;
    const two = second().finally(() => void (open = 0));
    two.catch(() => {});
    await waiting(() => 1 + open);
    await gate.query(`SELECT pg_advisory_unlock(${PAUSE})`);
    return Promise.all([one, two]);
  }
  /** Runs `write` while the transaction of a tool is finished but not committed. */
  async function whileHeld<T>(
    tool: (tx: Prisma.TransactionClient) => Promise<unknown>,
    write: () => Promise<T>
  ): Promise<T> {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = inTransaction(async (tx) => {
      await tool(tx);
      held.resolve();
      await release.promise;
    });
    await Promise.race([held.promise, holder]);
    try {
      // Not released before the answer: the refusal must not wait for the tool.
      return await write();
    } finally {
      release.resolve();
      await holder;
    }
  }

  const named = (name: string) =>
    h.db.productVariant.findMany({ where: { name }, orderBy: { createdAt: 'asc' } });
  const ownRows = () =>
    h.db.productVariant.findMany({
      where: { createdById: { not: null } },
      select: { id: true, name: true, productId: true, createdById: true },
      orderBy: { name: 'asc' },
    });
  const BUSY = { status: 503, body: { code: 'variant_busy' } };

  describe('of one person', () => {
    it.each([
      ['create', 'create'],
      ['create', 'rename'],
      ['rename', 'create'],
    ] as [OwnWrite, OwnWrite][])(
      '%s, then %s to one name: the second finds it taken',
      async (a, b) => {
        const [first, second] = await meet('product_variants', OWN[a], OWN[b]);
        expect(first.status).toBe(200);
        expect(second).toMatchObject({ status: 409, body: { canReject: false } });
        expect(second.body.cards[0].matchedVariant).toMatchObject({
          id: first.body.variant.id,
          isOwn: true,
        });
        expect(await named(NEW)).toHaveLength(1);
        expect((await OWN[b]()).status).toBe(409);
      }
    );

    it('two renames of two variants to one name: the second finds it taken', async () => {
      await h.db.$executeRaw`
        INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt")
        VALUES ('other', 'Иной', 'Иной', '', 'apple', 'anna', now())`;
      const { PATCH } = await import('@/app/api/products/[productId]/variants/[variantId]/route');
      const other = async () => {
        const params = Promise.resolve({ productId: 'apple', variantId: 'other' });
        const response = await as('anna', () => PATCH(request('PATCH', { name: NEW }), { params }));
        return { status: response.status, body: await response.json() };
      };
      const [first, second] = await meet('product_variants', OWN.rename, other);
      expect([first.status, second.status]).toEqual([200, 409]);
      expect(await named(NEW)).toHaveLength(1);
    });

    it.each([
      ['rename', 'delete', [200, 200]],
      ['delete', 'rename', [200, 404]],
      ['delete', 'delete', [200, 404]],
      ['delete', 'create', [200, 200]],
      ['create', 'delete', [200, 200]],
    ] as [OwnWrite, OwnWrite, number[]][])(
      '%s, then %s: one after the other',
      async (a, b, codes) => {
        const [first, second] = await meet('product_variants', OWN[a], OWN[b]);
        expect([first.status, second.status]).toEqual(codes);
        expect(await h.db.productVariant.count({ where: { id: 'mine' } })).toBe(0);
        const kept = a === 'create' || b === 'create' ? 1 : 0;
        expect(await named(NEW)).toHaveLength(kept);
      }
    );
  });

  describe('with the product editor', () => {
    it.each(WRITES)('the editor first, then %s', async (write) => {
      const [saved, answer] = await meet('product_variants', editor, OWN[write]);
      expect(saved.status).toBe(200);
      if (write === 'delete') {
        expect(answer.status).toBe(200);
        return;
      }
      expect(answer).toMatchObject({ status: 409, body: { canReject: false } });
      expect(await named(NEW)).toMatchObject([{ createdById: null }]);
      expect(await ownRows()).toMatchObject([{ id: 'mine', name: 'Мой' }]);
    });

    it.each(WRITES)('%s first, then the editor: both are saved', async (write) => {
      const [answer, saved] = await meet('product_variants', OWN[write], editor);
      expect([answer.status, saved.status]).toEqual([200, 200]);
      expect(saved.body.variants.map(({ name }: { name: string }) => name).sort()).toEqual([
        'Гала',
        NEW,
      ]);
      const owners = (await named(NEW)).map(({ createdById }) => createdById).sort();
      expect(owners).toEqual(write === 'delete' ? [null] : ['anna', null]);
    });
  });

  describe('with a merge of the catalogue', () => {
    it.each(WRITES)('%s is refused whole while it works', async (write) => {
      const before = await h.stateOf();
      let refused: Answer | undefined;
      const stopped = whileHeld(
        async (tx) => {
          await merge(tx);
        },
        async () => (refused = await OWN[write]())
      );
      await stopped;
      expect(refused).toMatchObject(BUSY);
      // Only the merge has written: the own row moved, with its name and owner.
      expect(await ownRows()).toEqual([
        { id: 'mine', name: 'Мой', productId: 'pear', createdById: 'anna' },
      ]);
      expect(before.product_variants).toHaveLength(3);
      // The same request then gets the ordinary answer, and the new address works.
      expect((await OWN[write]()).status).toBe(404);
      expect((await OWN[write]('pear')).status).toBe(200);
    });

    it.each(WRITES)('%s first: the merge sees its result', async (write) => {
      const [answer] = await meet('product_variants', OWN[write], () => inTransaction(merge));
      expect(answer.status).toBe(200);
      const names = { create: ['Мой', NEW], rename: [NEW], delete: [] }[write];
      expect((await ownRows()).map(({ name, productId }) => [name, productId])).toEqual(
        names.map((name) => [name, 'pear'])
      );
    });
  });

  describe('with the replacement of the catalogue', () => {
    // It takes only a catalogue without own variants, so there is nothing to rename or delete.
    it('a creation is refused whole while it works', async () => {
      await h.db.productVariant.delete({ where: { id: 'mine' } });
      expect(await whileHeld(replacement, OWN.create)).toMatchObject(BUSY);
      expect(await ownRows()).toEqual([]);
      expect((await OWN.create()).status).toBe(404);
    });

    it.each(WRITES)('%s first: the replacement sees its result', async (write) => {
      const [answer, replaced] = await meet('product_variants', OWN[write], () =>
        inTransaction(replacement).then(
          () => 'replaced',
          (error: Error) => error.message
        )
      );
      expect(answer.status).toBe(200);
      expect(replaced).toBe(write === 'delete' ? 'replaced' : 'refused');
    });
  });

  describe('with the deletion of the account', () => {
    it.each(WRITES)('the deletion first, then %s: nothing is left', async (write) => {
      const [deleted, answer] = await meet('users', deletion, OWN[write]);
      expect([deleted.status, answer.status]).toEqual([200, 404]);
      expect(await h.db.user.count({ where: { id: 'anna' } })).toBe(0);
      expect(await named(NEW)).toEqual([]);
      expect(await named('Мой')).toEqual([]);
    });

    it.each(WRITES)('%s first, then the deletion: nothing is left', async (write) => {
      const [answer, deleted] = await meet('product_variants', OWN[write], deletion);
      expect([answer.status, deleted.status]).toEqual([200, 200]);
      expect(await named(NEW)).toEqual([]);
      expect(await named('Мой')).toEqual([]);
      expect(await h.db.productVariant.count()).toBe(2);
    });
  });

  // FR-5: a write that waits for its locks may wake up to another person than the one it began for.
  it.each(WRITES)(
    '%s is refused as unknown when the person becomes a guest before the locks',
    async (write) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = inTransaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = 'apple' FOR UPDATE`;
        held.resolve();
        await release.promise;
        await tx.user.update({ where: { id: 'anna' }, data: { isGuest: true } });
      });
      await Promise.race([held.promise, holder]);
      const before = await h.db.productVariant.findMany({ orderBy: { id: 'asc' } });
      const answer = OWN[write]();
      try {
        await waiting(1);
      } finally {
        release.resolve();
        await holder;
      }
      expect(await answer).toEqual({ status: 404, body: { error: 'Product not found' } });
      expect(await h.db.productVariant.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    }
  );

  describe('a refusal because of a lock', () => {
    it.each([
      'products',
      'product_variants',
      'items',
      'variant_favorites',
      'list_history_items',
      'family_items',
    ])('a held %s refuses each write at once, and it succeeds afterwards', async (table) => {
      const before = await h.stateOf();
      for (const write of WRITES) {
        const refused = await whileHeld(
          (tx) => tx.$executeRawUnsafe(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`),
          OWN[write]
        );
        expect([write, refused]).toMatchObject([write, BUSY]);
      }
      expect(await h.stateOf()).toEqual(before);
      expect((await OWN.create()).status).toBe(200);
      expect((await OWN.delete()).status).toBe(200);
    });

    it('a wait over the limit and a deadlock are refused whole', { timeout: 30_000 }, async () => {
      const before = await h.stateOf();
      const waited = await whileHeld(
        (tx) => tx.$queryRaw`SELECT id FROM products WHERE id = 'apple' FOR UPDATE`,
        OWN.create
      );
      expect(waited).toMatchObject(BUSY);
      expect(await h.stateOf()).toEqual(before);

      // The other side holds an item of the variant and waits for the product. It began to wait
      // long ago, so PostgreSQL ends the deletion, which closes the circle: in its cascade.
      await pause('product_variants', 'DELETE');
      const other = await new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 1,
      }).connect();
      try {
        await other.query('BEGIN');
        await other.query(`SELECT id FROM items WHERE id = 'item' FOR UPDATE`);
        const removing = OWN.delete();
        await waiting(1);
        const product = other.query(`SELECT id FROM products WHERE id = 'apple' FOR UPDATE`);
        await waiting(2);
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        await gate.query(`SELECT pg_advisory_unlock(${PAUSE})`);
        expect(await removing).toMatchObject(BUSY);
        await product;
      } finally {
        await other.query('ROLLBACK');
        other.release(true);
      }
      expect(await h.stateOf()).toEqual(before);
      expect((await OWN.delete()).status).toBe(200);
    });
  });
});
