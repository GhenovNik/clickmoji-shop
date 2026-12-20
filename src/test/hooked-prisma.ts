import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';

/** A real client for the PostgreSQL tests that can be held or broken before a chosen query. */
export function createHookedPrisma(url: string | undefined) {
  const hooks = {
    /** Gets `Model.operation`, or the text of a raw query. */
    before: async (_query: string): Promise<void> => undefined,
  };
  const prisma = new PrismaClient({ adapter: createPrismaPgAdapter(url) }).$extends({
    query: {
      $allOperations: async ({ model, operation, args, query }) => {
        await hooks.before(
          model ? `${model}.${operation}` : String((args as { sql?: string }).sql)
        );
        return query(args);
      },
    },
  }) as unknown as PrismaClient;
  return { prisma, hooks };
}
export type PrismaHooks = ReturnType<typeof createHookedPrisma>['hooks'];
