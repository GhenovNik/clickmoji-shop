import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { vi } from 'vitest';
import { cleanUp } from './disposable-cleanup';
import { disposableDatabases } from './disposable-databases';

/**
 * A database for one test file: a copy of the migrated one that INTEGRATION_DATABASE_URL names, so
 * nothing in that one is changed or removed. The user needs CREATEDB, and nobody may be connected to
 * the copied database at that moment. Call `remove` in `afterAll`: it also runs after a setup that
 * broke half way, and removes the copy only when its creation was confirmed.
 */
export function ownDatabase() {
  let server: pg.Client | undefined;
  const databases = disposableDatabases(
    { query: (sql) => server!.query(sql) },
    `own_variants_${randomUUID().slice(0, 8)}`
  );
  return {
    /** The address of the copy, which the application uses from now on. */
    async create(): Promise<string> {
      const address = new URL(process.env.INTEGRATION_DATABASE_URL!);
      const template = address.pathname.slice(1);
      if (address.hostname !== '127.0.0.1' || !/^[a-z0-9_]+_test$/.test(template)) {
        throw new Error('INTEGRATION_DATABASE_URL must name a *_test database on 127.0.0.1');
      }
      address.pathname = '/postgres';
      const client = new pg.Client({ connectionString: address.href });
      await client.connect();
      server = client;
      address.pathname = `/${await databases.create(template)}`;
      vi.stubEnv('DATABASE_URL', address.href);
      return address.href;
    },
    /** Runs `steps` first: they close what the test has opened. */
    remove: (steps: Record<string, () => unknown>) =>
      cleanUp({
        ...steps,
        'the client of the application': async () =>
          (await import('@/lib/prisma')).prisma.$disconnect(),
        'the database': () => databases.removeAll(),
        'the client of the server': () => server?.end(),
        'the environment': () => vi.unstubAllEnvs(),
      }),
  };
}
