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
/** The events and the people that the database holds before the run. */
const chain: { id: string; guestId: string }[] = [];
const people: { id: string }[] = [];
const createEvent = vi.fn(async (_args: object) => ({ id: 'f-own' }));
const findEvent = vi.fn(
  async ({ where }: { where: { guestId: string } }) =>
    chain.find(({ guestId }) => guestId === where.guestId) ?? null
);
const disconnect = vi.fn(async () => undefined);
const client = {
  user: { ...model('user'), findMany: async () => people },
  category: model('category'),
  funnelEvent: { ...model('funnelEvent'), findFirst: findEvent, create: createEvent },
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
  chain.length = 0;
  people.length = 0;
  createEvent.mockClear();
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

describe('the visit that opens a funnel chain', () => {
  const CHAIN = 'guest_it_chain_0001';
  const foreign = { id: 'f-foreign', guestId: CHAIN };
  const refused = new Error('the creation was refused');

  /** The scenario of an integration test: what it does after the visit, and its cleanup. */
  async function scenario() {
    const rows = ownRows(client);
    const went = vi.fn();
    const error: unknown = await rows
      .visit(CHAIN)
      .then(went)
      .catch((reason: unknown) => reason);
    await rows.cleanUp();
    return { error, went };
  }

  it('deletes exactly the event that it has created', async () => {
    const { went } = await scenario();
    expect(went).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([['funnelEvent', byIds('f-own')]]);
  });

  it('stops at a chain with an earlier event, also when the creation is refused', async () => {
    chain.push(foreign);
    createEvent.mockRejectedValueOnce(refused);
    const { error, went } = await scenario();
    createEvent.mockReset().mockResolvedValue({ id: 'f-own' });
    expect(sent).toEqual([]);
    expect(went).not.toHaveBeenCalled();
    expect(String(error)).toContain(CHAIN);
  });

  it('takes no event of the chain when the creation is refused after the check', async () => {
    // Somebody writes into the chain between the check and the creation.
    createEvent.mockImplementationOnce(async () => {
      chain.push(foreign);
      throw refused;
    });
    const { error, went } = await scenario();
    expect(sent).toEqual([]);
    expect(went).not.toHaveBeenCalled();
    expect(error).toBe(refused);
  });

  it('stops when the chain cannot be read', async () => {
    findEvent.mockRejectedValueOnce(broken);
    const { error } = await scenario();
    expect(error).toBe(broken);
    expect(createEvent).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});

describe('a person whom a route creates', () => {
  const answer = (status: number, id?: string) => async () =>
    Response.json({ user: id && { id } }, { status });

  it('is an own row, and the answer can still be read', async () => {
    const rows = ownRows(client);
    const response = await rows.personOf(answer(201, 'u-new'));
    expect(await response.json()).toEqual({ user: { id: 'u-new' } });
    await rows.cleanUp();
    expect(sent).toEqual([['user', byIds('u-new')]]);
  });

  it.each([
    ['a present person with 200', 200, 'u-present'],
    ['a present person with 201', 201, 'u-present'],
    ['an unknown person with 200', 200, 'u-new'],
    ['a refusal', 503, undefined],
    ['no id', 201, undefined],
  ])('is not taken from %s', async (_name, status, id) => {
    people.push({ id: 'u-present' });
    const rows = ownRows(client);
    await expect(rows.personOf(answer(status, id))).rejects.toThrow();
    await rows.cleanUp();
    expect(sent).toEqual([]);
  });
});
