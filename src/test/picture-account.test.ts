// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ownDatabase } from './own-database';
import { acceptPictures, emptyPictureAccount } from './picture-account';

// Raw SQL is not seen by the guard of the Prisma client, so these helpers ask for themselves.
// The server here is a fake; own-database.test.ts does the same on PostgreSQL.
const server = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('pg', () => ({
  default: {
    Client: class {
      connect = async () => {};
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
  'AC-3 %s checks and changes our database in one transaction',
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
  'AC-3 %s changes nothing in a database that the file has not made',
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
)('AC-3 %s refuses a database of the same name %s', async (_name, _other, identity, change) =>
  refuses(change, await create(), identity)
);

it.each(CHANGES)('AC-3 %s refuses when the identity cannot be read', async (_name, change) => {
  const { db, read, change: changed } = client(await create(), OURS);
  read.mockRejectedValue(new Error('permission denied'));
  await expect(change(db)).rejects.toThrow('permission denied');
  read.mockResolvedValue([]);
  await expect(change(db)).rejects.toThrow(REFUSED);
  expect(changed).not.toHaveBeenCalled();
});

it.each(CHANGES)('AC-3 %s refuses from the beginning of the removal', async (_name, change) => {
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

const madeName = () =>
  /CREATE DATABASE (\w+)/.exec(server.query.mock.calls.map(([sql]) => sql).join('\n'))![1];

it.each(CHANGES)('AC-3 %s refuses a database whose creation was refused', async (_name, change) => {
  server.query.mockImplementation(async (sql: string) => {
    if (/^CREATE/.test(sql)) throw new Error('refused');
    return { rows: [{ identity: OURS }] };
  });
  await expect(create()).rejects.toThrow('was not confirmed');
  await refuses(change, madeName(), OURS);
});

it.each(CHANGES)(
  'AC-3 %s refuses when the server does not tell what it has made',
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
  'AC-3 %s refuses a database whose identity comes after the removal began',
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
