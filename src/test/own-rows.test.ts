// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ownRows } from './own-rows';

// The cleanup that the guest integration tests run (AGE-2113), over a client that only records:
// what it would delete after a setup that failed is never tried on a real database.

const sent: [string, unknown][] = [];
const refuse = new Set<string>();
const model = (name: string) => ({
  deleteMany: async (args: unknown) => {
    sent.push([name, args]);
    if (refuse.has(name)) throw new Error(`${name} refused`);
    return { count: 1 };
  },
});
const disconnect = vi.fn(async () => undefined);
const client = {
  user: model('user'),
  category: model('category'),
  funnelEvent: model('funnelEvent'),
  $disconnect: disconnect,
};
const byIds = (...ids: string[]) => ({ where: { id: { in: ids } } });
const broken = new Error('the setup failed');

/** The hooks of an integration test whose setup stops after the given rows. */
async function run(...created: ['user' | 'category' | 'funnelEvent', string][]) {
  const rows = ownRows(client);
  const setup = rows.setUp(async () => {
    for (const [name, id] of created) rows.add(name, id);
    throw broken;
  });
  await expect(setup).rejects.toBe(broken);
  await rows.cleanUp();
}

beforeEach(() => {
  sent.length = 0;
  refuse.clear();
  disconnect.mockClear();
});

describe('the cleanup after a setup that failed', () => {
  it('sends no delete before a row exists, and disconnects', async () => {
    await run();
    expect(sent).toEqual([]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('deletes a person and no category when only the person exists', async () => {
    await run(['user', 'u1']);
    expect(sent).toEqual([['user', byIds('u1')]]);
  });

  it('deletes exactly the category that exists', async () => {
    await run(['category', 'c1']);
    expect(sent).toEqual([['category', byIds('c1')]]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('deletes everything that was created before the failure', async () => {
    await run(['category', 'c1'], ['user', 'u1'], ['user', 'u2'], ['funnelEvent', 'f1']);
    expect(sent).toEqual([
      ['funnelEvent', byIds('f1')],
      ['user', byIds('u1', 'u2')],
      ['category', byIds('c1')],
    ]);
  });

  it('goes on and disconnects when a delete is refused, and leaves the error to the setup', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    refuse.add('user');
    await run(['user', 'u1'], ['category', 'c1']);
    expect(sent.map(([name]) => name)).toEqual(['user', 'category']);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});

describe('own rows', () => {
  it('reports a refused delete after a setup that succeeded', async () => {
    refuse.add('user');
    const rows = ownRows(client);
    await rows.setUp(async () => rows.add('user', 'u1'));
    await expect(rows.cleanUp()).rejects.toThrow('user refused');
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, '', 7])('does not take %s for an id', (id) => {
    expect(() => ownRows(client).add('category', id as never)).toThrow('No id');
  });
});
