// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ownDatabase } from './own-database';
import { acceptPictures, emptyPictureAccount } from './picture-account';

// Raw SQL is not seen by the guard of the Prisma client, so these helpers ask for themselves.
// The server here is a fake; own-database.test.ts does the same on PostgreSQL.
const server = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(async () => {}) }));
vi.mock('pg', () => ({
  default: {
    Client: class {
      connect = server.connect;
      end = async () => {};
      query = server.query;
    },
  },
}));

const OURS = '7001/16500';
const REFUSED = 'changes only a database that this test file has made';
const CHANGES = [
  ['emptyPictureAccount', emptyPictureAccount],
  ['acceptPictures', acceptPictures],
] as const;

/** A client whose connections are to the database `identity` with this name. */
function client(name: string, identity: unknown) {
  const read = vi.fn(async () => [{ name, identity }]);
  const change = vi.fn(async () => 0);
  const outside = vi.fn(async () => [{ name, identity }]);
  const db = {
    $queryRaw: outside,
    $executeRaw: outside,
    $transaction: vi.fn((work: (tx: object) => Promise<unknown>) =>
      work({ $queryRaw: read, $executeRaw: change })
    ),
  };
  return { db: db as unknown as PrismaClient, read, change, outside, transaction: db.$transaction };
}

let database: ReturnType<typeof ownDatabase>;
const create = async () =>
  new URL(await database.create('postgresql://postgres@127.0.0.1:1/any_test')).pathname.slice(1);
/** What the server answers when it is asked for the identity of the database it has just made. */
const answer = (rows: () => object[]) =>
  server.query.mockImplementation(async (sql: string) => ({
    rows: /^\s*SELECT/.test(sql) ? rows() : [],
  }));

beforeEach(() => {
  database = ownDatabase();
  answer(() => [{ identity: OURS }]);
});
afterEach(() => database.remove({}));

it.each(CHANGES)(
  'AC-17 %s checks and changes our database in one transaction',
  async (_name, change) => {
    const { db, read, change: changed, outside, transaction } = client(await create(), OURS);
    await change(db);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(outside).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalled();
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(changed.mock.invocationCallOrder[0]);
  }
);

async function refuses(change: (db: PrismaClient) => Promise<unknown>, name: string, id: unknown) {
  const { db, change: changed, outside } = client(name, id);
  await expect(Promise.resolve(change(db))).rejects.toThrow(REFUSED);
  expect(changed).not.toHaveBeenCalled();
  expect(outside).not.toHaveBeenCalled();
}

it.each(CHANGES)(
  'AC-17 %s changes nothing in a database that the file has not made',
  (_name, change) => refuses(change, 'own_fixture_0a1b2c3d_0_test', OURS)
);

it.each(
  CHANGES.flatMap(([name, change]) =>
    [
      ['on another server', '7002/16500'],
      ['with another OID', '7001/16501'],
      ['whose identity is null', null],
    ].map(([other, identity]) => [name, other, identity, change] as const)
  )
)('AC-17 %s refuses a database of the same name %s', async (_name, _other, identity, change) =>
  refuses(change, await create(), identity)
);

it.each(CHANGES)('AC-17 %s refuses when the identity cannot be read', async (_name, change) => {
  const { db, read, change: changed } = client(await create(), OURS);
  read.mockRejectedValue(new Error('permission denied'));
  await expect(change(db)).rejects.toThrow('permission denied');
  read.mockResolvedValue([]);
  await expect(change(db)).rejects.toThrow(REFUSED);
  expect(changed).not.toHaveBeenCalled();
});

it.each(CHANGES)('AC-17 %s refuses from the beginning of the removal', async (_name, change) => {
  const name = await create();
  const dropped = () => server.query.mock.calls.some(([sql]) => /^DROP/.test(sql));
  await database.remove({
    'a change': async () => {
      expect(dropped()).toBe(false);
      await refuses(change, name, OURS);
    },
  });
  expect(dropped()).toBe(true);
  await refuses(change, name, OURS);
  // The server gives the name once more: another database.
  await refuses(change, name, '7001/16501');
});

describe('AC-17 one fixture has one database', () => {
  const OTHER = '7001/16777';
  it.each(
    CHANGES.flatMap(([name, change]) => [
      [name, 'also when it would succeed', OTHER, change] as const,
      [name, 'also when it would fail', null, change] as const,
    ])
  )('AC-17 %s: a second creation is refused, %s', async (_name, _case, second, change) => {
    const name = await create();
    answer(() => [{ identity: second }]);
    const asked = [server.connect.mock.calls.length, server.query.mock.calls.length];
    await expect(create()).rejects.toThrow('makes one database');
    expect([server.connect.mock.calls.length, server.query.mock.calls.length]).toEqual(asked);
    // The first one stays ours until the removal.
    const { db, change: changed } = client(name, OURS);
    await change(db);
    expect(changed).toHaveBeenCalled();
    await database.remove({});
    await refuses(change, name, OURS);
    await refuses(change, name, OTHER);
  });

  it.each(CHANGES)('AC-17 %s: a creation after a failed one is refused', async (_name, change) => {
    answer(() => [{ identity: null }]);
    await expect(create()).rejects.toThrow('identity');
    answer(() => [{ identity: OURS }]);
    const asked = server.query.mock.calls.length;
    await expect(create()).rejects.toThrow('makes one database');
    expect(server.query.mock.calls).toHaveLength(asked);
    await refuses(change, madeName(), OURS);
  });

  it('AC-17 a creation after the removal asks nothing of the server', async () => {
    await database.remove({});
    const asked = server.connect.mock.calls.length;
    await expect(create()).rejects.toThrow('makes one database');
    expect(server.connect.mock.calls).toHaveLength(asked);
  });
});

describe('AC-17 the removal and a change', () => {
  const dropped = () => server.query.mock.calls.some(([sql]) => /^DROP/.test(sql));
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  it.each(
    CHANGES.flatMap(([name, change]) =>
      (['ends', 'fails'] as const).map((end) => [name, end, change] as const)
    )
  )('AC-17 the removal waits until %s, which runs, %s', async (_name, end, change) => {
    const { db, change: changed, transaction } = client(await create(), OURS);
    const written = Promise.withResolvers<number>();
    const committed = Promise.withResolvers<void>();
    const real = transaction.getMockImplementation()!;
    transaction.mockImplementation(async (work) => {
      await real(work);
      await committed.promise;
    });
    changed.mockReturnValueOnce(written.promise);
    const running = change(db).then(
      () => 'ends',
      () => 'fails'
    );
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const step = vi.fn();
    const removal = database.remove({ step });
    await turn();
    expect([step.mock.calls.length, dropped()]).toEqual([0, false]);
    if (end === 'fails') written.reject(new Error('refused'));
    else {
      written.resolve(0);
      await turn();
      // Its statements are done, and its transaction is not.
      expect([step.mock.calls.length, dropped()]).toEqual([0, false]);
      committed.resolve();
    }
    expect(await running).toBe(end);
    await removal;
    expect([step.mock.calls.length, dropped()]).toEqual([1, true]);
  });

  it.each(CHANGES)('AC-17 no change of %s begins after the removal', async (_name, change) => {
    const name = await create();
    const orders: string[][] = [];
    // The removal begins this many steps of the queue after the identity has been read.
    for (let steps = 0; steps <= 12; steps += 1) {
      const fixture = ownDatabase();
      await fixture.create('postgresql://postgres@127.0.0.1:1/any_test');
      const order: string[] = [];
      const { db, read, change: changed } = client(name, OURS);
      changed.mockImplementation(async () => {
        if (!order.includes('change')) order.push('change');
        return 0;
      });
      let removal: Promise<void> | undefined;
      read.mockImplementation(async () => {
        void (async () => {
          for (let i = 0; i < steps; i += 1) await null;
          order.push('removal');
          removal = fixture.remove({});
        })();
        return [{ name, identity: OURS }];
      });
      await change(db).catch(() => {});
      await vi.waitFor(() => expect(removal).toBeDefined());
      await removal;
      orders.push(order);
    }
    expect(orders).not.toContainEqual(['removal', 'change']);
    expect(orders).toContainEqual(['removal']);
    expect(orders).toContainEqual(['change', 'removal']);
  });
});

const madeName = () =>
  /CREATE DATABASE (\w+)/.exec(server.query.mock.calls.map(([sql]) => sql).join('\n'))![1];

it.each(CHANGES)(
  'AC-17 %s refuses a database whose creation was refused',
  async (_name, change) => {
    server.query.mockImplementation(async (sql: string) => {
      if (/^CREATE/.test(sql)) throw new Error('refused');
      return { rows: [{ identity: OURS }] };
    });
    await expect(create()).rejects.toThrow('was not confirmed');
    await refuses(change, madeName(), OURS);
  }
);

it.each(CHANGES)(
  'AC-17 %s refuses when the server does not tell what it has made',
  async (_name, change) => {
    for (const rows of [[], [{ identity: null }]]) {
      answer(() => rows);
      await expect(create()).rejects.toThrow('identity');
      await refuses(change, madeName(), null);
      await database.remove({});
      database = ownDatabase();
    }
  }
);

it.each(CHANGES)(
  'AC-17 %s refuses a database whose identity comes after the removal began',
  async (_name, change) => {
    const asked = Promise.withResolvers<void>();
    const told = Promise.withResolvers<{ rows: object[] }>();
    server.query.mockImplementation((sql: string) => {
      if (!/^\s*SELECT/.test(sql)) return Promise.resolve({ rows: [] });
      asked.resolve();
      return told.promise;
    });
    const creation = create().then(
      () => 'made',
      () => 'refused'
    );
    // Before the fix nothing asks for the identity, and the creation just ends.
    await Promise.race([asked.promise, creation]);
    const removal = database.remove({});
    told.resolve({ rows: [{ identity: OURS }] });
    await removal;
    expect(await creation).toBe('refused');
    await refuses(change, madeName(), OURS);
  }
);
