// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { disposableDatabases } from './disposable-databases';

/** A server that only writes down what it is sent, and answers with `answers` in turn, then with success. */
function fakeServer(...answers: (Error | Promise<unknown> | undefined)[]) {
  const sent: string[] = [];
  return {
    sent,
    drops: () => sent.filter((sql) => sql.includes('DROP')),
    async query(sql: string) {
      sent.push(sql);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      await answer;
    },
  };
}
const exists = () =>
  Object.assign(new Error('database "run_0_test" already exists'), { code: '42P04' });
const lost = () => new Error('Connection terminated unexpectedly');
const drop = (name: string) => `DROP DATABASE ${name} WITH (FORCE)`;

describe('disposable databases', () => {
  it.each([
    ['refused because the database exists', exists],
    ['with a lost connection', lost],
  ])('a creation %s is never followed by a removal of that name', async (_name, failure) => {
    const cause = failure();
    const server = fakeServer(undefined, cause);
    const databases = disposableDatabases(server, 'run');
    const first = await databases.create();
    // The error names the database, so that a person can look at it.
    const error = await databases.create(first).catch((reason: unknown) => reason);
    const last = await databases.create();
    await databases.removeAll();

    expect(server.sent.slice(0, 3)).toEqual([
      'CREATE DATABASE run_0_test',
      'CREATE DATABASE run_1_test TEMPLATE run_0_test',
      'CREATE DATABASE run_2_test',
    ]);
    expect([first, last]).toEqual(['run_0_test', 'run_2_test']);
    expect(server.drops()).toEqual([drop(first), drop(last)]);
    expect(error).toMatchObject({ message: expect.stringContaining('run_1_test'), cause });
  });

  it('sends nothing when no creation was confirmed', async () => {
    const server = fakeServer(exists());
    const databases = disposableDatabases(server, 'run');
    await expect(databases.create()).rejects.toThrow('run_0_test');
    await databases.removeAll();
    expect(server.sent).toEqual(['CREATE DATABASE run_0_test']);
  });

  it.each([
    ['is confirmed', undefined, [drop('run_0_test')]],
    ['fails', lost(), []],
  ])('waits for a creation that still runs, which %s', async (_name, failure, drops) => {
    const answer = Promise.withResolvers<void>();
    const server = fakeServer(answer.promise);
    const databases = disposableDatabases(server, 'run');
    const creation = databases.create().catch(() => {});
    const removal = databases.removeAll();
    // Setup that goes on after its hook has timed out must not leave a new database behind.
    await expect(databases.create()).rejects.toThrow('removal has begun');
    expect(server.drops()).toEqual([]);
    if (failure) answer.reject(failure);
    else answer.resolve();
    await Promise.all([creation, removal]);
    expect(server.drops()).toEqual(drops);
  });

  it('removes the others when one removal fails, and names the one that is left', async () => {
    const server = fakeServer(undefined, undefined, lost());
    const databases = disposableDatabases(server, 'run');
    await databases.create();
    await databases.create();
    await expect(databases.removeAll()).rejects.toThrow('run_0_test');
    expect(server.drops()).toEqual([drop('run_0_test'), drop('run_1_test')]);
  });
});
