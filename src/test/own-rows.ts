import type { PrismaClient } from '@prisma/client';

type Deletable = {
  deleteMany: (args: { where: { id: { in: string[] } } }) => Promise<unknown>;
};
type Model = 'funnelEvent' | 'user' | 'category';
type Id = { id: string };
type Client = Record<Model, Deletable> & {
  user: { findMany: (args: { select: { id: true } }) => Promise<Id[]> };
  funnelEvent: {
    findFirst: (args: { where: { guestId: string }; select: { id: true } }) => Promise<Id | null>;
    create: (args: {
      data: { type: 'VISIT'; guestId: string };
      select: { id: true };
    }) => Promise<Id>;
  };
  $disconnect: () => Promise<void>;
};

/** Lists, items, history and own products go with their person, other products with the category. */
const ORDER: Model[] = ['funnelEvent', 'user', 'category'];

/**
 * The rows that a run of an integration test has created itself, and their cleanup. A model without
 * a confirmed id gets no command at all: Prisma drops `{ id: undefined }` from a filter, and the
 * delete would take every row of the database.
 */
export function ownRows(db: Client) {
  const ids: Record<Model, string[]> = { funnelEvent: [], user: [], category: [] };
  let setupFailed = false;

  /** Call it with the id that the `create` of the row returned, before anything else can fail. */
  function add(model: Model, id: string) {
    if (typeof id !== 'string' || !id) throw new Error(`No id of a created row: ${model}`);
    ids[model].push(id);
  }

  /**
   * Stops a scenario whose funnel chain holds an event already. The start of a guest gives the
   * ownerless events of its chain to that guest, and they would be deleted together.
   */
  async function freshChain(guestId: string) {
    const present = await db.funnelEvent.findFirst({ where: { guestId }, select: { id: true } });
    if (present) throw new Error(`The funnel chain ${guestId} holds events of somebody else`);
  }

  return {
    add,
    freshChain,
    /**
     * The visit that opens a chain. It belongs to nobody, so it does not go with a person. Not by
     * recordFunnelEvent: that hides a failed write, and a row read back by its chain may be foreign.
     */
    async visit(guestId: string) {
      await freshChain(guestId);
      const data = { type: 'VISIT', guestId } as const;
      add('funnelEvent', (await db.funnelEvent.create({ data, select: { id: true } })).id);
    },
    /**
     * A person whom a route creates. The route may answer with a present person as well, so the
     * proof is the status of a creation and an id that nobody had before the request.
     */
    async personOf(ask: () => Promise<Response>) {
      const before = await db.user.findMany({ select: { id: true } });
      const response = await ask();
      if (response.status !== 201) throw new Error(`No person was created: ${response.status}`);
      const { user } = (await response.clone().json()) as { user: Id };
      if (before.some(({ id }) => id === user.id)) throw new Error('The person was there before');
      add('user', user.id);
      return response;
    },
    async setUp(run: () => Promise<void>) {
      try {
        await run();
      } catch (error) {
        setupFailed = true;
        throw error;
      }
    },
    /** Tries every model and always disconnects. After a failed setup that error is the one to see. */
    async cleanUp() {
      const errors: unknown[] = [];
      for (const model of ORDER) {
        if (ids[model].length === 0) continue;
        await db[model]
          .deleteMany({ where: { id: { in: [...ids[model]] } } })
          .catch((error: unknown) => errors.push(error));
      }
      await db.$disconnect().catch((error: unknown) => errors.push(error));
      if (errors.length === 0) return;
      if (!setupFailed) throw errors[0];
      console.error('The cleanup after the failed setup failed as well:', ...errors);
    },
  };
}
export type OwnRows = ReturnType<typeof ownRows>;

/**
 * The same client for code that looks for people by itself, as the cleanup of inactive guests does:
 * it finds and deletes only the people of `ids`, whatever else the database holds.
 */
export function onlyPeople(db: PrismaClient, ids: readonly string[]) {
  const only = <T extends { where?: object }>(args: T) => ({
    ...args,
    where: { AND: [{ id: { in: [...ids] } }, args.where ?? {}] },
  });
  return db.$extends({
    query: {
      user: {
        findMany: ({ args, query }) => query(only(args)),
        deleteMany: ({ args, query }) => query(only(args)),
      },
    },
  }) as unknown as PrismaClient;
}
