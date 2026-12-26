// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { cleanUp, disposableRole, withCleanup } from './disposable-cleanup';
import { disposableDatabases } from './disposable-databases';

/** A server that only writes down what it is sent. `answer` may fail or wait for a statement. */
function fakeServer(answer: (sql: string) => unknown = () => {}) {
  const sent: string[] = [];
  return {
    sent,
    async query(sql: string) {
      sent.push(sql);
      await answer(sql);
    },
  };
}
const exists = () => Object.assign(new Error('role "run_site" already exists'), { code: '42710' });
const lost = () => new Error('Connection terminated unexpectedly');
const fail = (error: Error) => () => {
  throw error;
};

// The refused and the unknown creation of a database are in disposable-databases.test.ts.
describe('a disposable role', () => {
  it('is removed once after a confirmed creation', async () => {
    const server = fakeServer();
    const role = disposableRole(server, 'run_site');
    expect(await role.create()).toBe('run_site');
    await expect(role.create()).rejects.toThrow('created once');
    await role.remove();
    await role.remove();
    expect(server.sent).toEqual(['CREATE ROLE run_site LOGIN', 'DROP ROLE run_site']);
  });

  it.each([
    ['refused because the role exists', exists()],
    ['with a lost connection', lost()],
  ])('is never removed after a creation %s', async (_name, cause) => {
    const server = fakeServer(fail(cause));
    const role = disposableRole(server, 'run_site');
    // The error names the role, so that a person can look at it.
    await expect(role.create()).rejects.toMatchObject({
      message: expect.stringContaining('run_site'),
      cause,
    });
    await role.remove();
    expect(server.sent).toEqual(['CREATE ROLE run_site LOGIN']);
  });

  it('sends nothing when it was never created', async () => {
    const server = fakeServer();
    const role = disposableRole(server, 'run_site');
    await role.remove();
    await expect(role.create()).rejects.toThrow('removal has begun');
    expect(server.sent).toEqual([]);
  });

  it.each([
    ['is confirmed', undefined, ['DROP ROLE run_site']],
    ['fails', lost(), []],
  ])('waits for a creation that still runs, which %s', async (_name, failure, drops) => {
    const answer = Promise.withResolvers<void>();
    const server = fakeServer((sql) => (sql.startsWith('CREATE') ? answer.promise : undefined));
    const role = disposableRole(server, 'run_site');
    const creation = role.create().catch(() => {});
    const removal = role.remove();
    // Time for a removal that would not wait.
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.sent).toEqual(['CREATE ROLE run_site LOGIN']);
    if (failure) answer.reject(failure);
    else answer.resolve();
    await Promise.all([creation, removal]);
    expect(server.sent.slice(1)).toEqual(drops);
  });

  it('is named when its removal fails', async () => {
    const server = fakeServer((sql) => {
      if (sql.startsWith('DROP')) throw lost();
    });
    const role = disposableRole(server, 'run_site');
    await role.create();
    await expect(role.remove()).rejects.toThrow('run_site');
  });
});

describe('the cleanup', () => {
  it('removes the role and the rest after a database could not be dropped', async () => {
    const server = fakeServer((sql) => {
      if (sql.startsWith('DROP DATABASE run_0_test')) throw lost();
    });
    const databases = disposableDatabases(server, 'run');
    const role = disposableRole(server, 'run_site');
    await databases.create();
    await databases.create();
    await role.create();
    server.sent.length = 0;
    const done: string[] = [];
    const cleaning = cleanUp({
      clients: fail(new Error('a client did not close')),
      databases: () => databases.removeAll(),
      role: () => role.remove(),
      directory: () => void done.push('directory'),
      connection: async () => void done.push('connection'),
    });
    const error = await cleaning.catch((reason: unknown) => reason);
    expect(server.sent).toEqual([
      'DROP DATABASE run_0_test WITH (FORCE)',
      'DROP DATABASE run_1_test WITH (FORCE)',
      'DROP ROLE run_site',
    ]);
    expect(done).toEqual(['directory', 'connection']);
    // Both failures are reported, and only those.
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as Error).message).toMatch(
      /clients: a client did not close; databases: .*run_0_test$/
    );
  });

  it('waits for each step before the next one and says nothing when all succeed', async () => {
    const order: string[] = [];
    await cleanUp({
      first: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        order.push('first');
      },
      second: () => void order.push('second'),
    });
    expect(order).toEqual(['first', 'second']);
  });
});
it('keeps the setup error even when several cleanup steps fail', async () => {
  const setup = new Error('creation failed');
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const disconnect = vi.fn();
  const steps = {
    first: () => {
      throw new Error('missing id');
    },
    second: () => Promise.reject(new Error('could not remove row')),
    disconnect,
  };
  try {
    await expect(
      withCleanup(async () => {
        throw setup;
      }, steps)
    ).rejects.toBe(setup);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith('Cleanup also failed:', expect.any(AggregateError));
    await expect(withCleanup(async () => {}, steps)).rejects.toThrow(
      /missing id.*could not remove row/
    );
    expect(disconnect).toHaveBeenCalledTimes(2);
  } finally {
    report.mockRestore();
  }
});
