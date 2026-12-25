import type { PrismaClient } from '@prisma/client';

type Deletable = {
  deleteMany: (args: { where: { id: { in: string[] } } }) => Promise<unknown>;
};
type Model = 'funnelEvent' | 'user' | 'category';
type Client = Record<Model, Deletable> & { $disconnect: () => Promise<void> };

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
  return {
    /** Call it with the id that the database returned, before anything else can fail. */
    add(model: Model, id: string) {
      if (typeof id !== 'string' || !id) throw new Error(`No id of a created row: ${model}`);
      ids[model].push(id);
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
