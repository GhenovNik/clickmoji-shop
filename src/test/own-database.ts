import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import pg from 'pg';
import { afterAll, vi } from 'vitest';
import { cleanUp, withCleanup } from './disposable-cleanup';
import { disposableDatabases } from './disposable-databases';

/**
 * The databases of this test file, from the creation to the beginning of the removal. Each is known
 * by its server and OID, as in `ai_database_identity()`: another database can have the same name.
 */
const made = new Set<string>();
/**
 * For helpers that change whole tables by raw SQL, which the guard of the Prisma client does not see.
 * Call it first in the transaction of the change: then both are on one connection.
 */
export async function requireOwnDatabase(tx: Pick<Prisma.TransactionClient, '$queryRaw'>) {
  const [row] = await tx.$queryRaw<{ identity: string | null }[]>`
    SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system()) || '/' || oid AS identity
    FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`;
  if (!row?.identity || !made.has(row.identity)) {
    throw new Error('This fixture changes only a database that this test file has made');
  }
}

/**
 * A database for one test file. The default copies a migrated template with no open connections;
 * fresh fixtures use only the server and start from template0. Both need CREATEDB. Register
 * `remove` in `afterAll` before setup: it drops only databases whose creation was confirmed.
 */
export function ownDatabase(mode: 'copy' | 'fresh' = 'copy') {
  let server: pg.Client | undefined;
  let identity: string | null | undefined;
  let removing = false;
  const databases = disposableDatabases(
    { query: (sql) => server!.query(sql) },
    `own_fixture_${randomUUID().slice(0, 8)}`
  );
  return {
    /** The address of our database, which the application uses from now on. */
    async create(source = process.env.INTEGRATION_DATABASE_URL!): Promise<string> {
      const address = new URL(source);
      const template = address.pathname.slice(1);
      // Do not let connection options redirect pg away from the confirmed database.
      if (
        address.hostname !== '127.0.0.1' ||
        !['postgres:', 'postgresql:'].includes(address.protocol) ||
        (address.search && address.search !== '?schema=public') ||
        !/^(?:[a-z0-9_]+_test|age1919_race)$/.test(template)
      ) {
        throw new Error('INTEGRATION_DATABASE_URL must name a *_test database on 127.0.0.1');
      }
      address.pathname = '/postgres';
      const client = new pg.Client({ connectionString: address.href });
      await client.connect();
      server = client;
      const name = await databases.create(mode === 'fresh' ? 'template0' : template);
      const { rows } = await client.query<{ identity: string | null }>(
        `SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system()) || '/' || oid AS identity
         FROM pg_catalog.pg_database WHERE datname = '${name}'`
      );
      identity = rows[0]?.identity;
      if (!identity || removing) throw new Error(`The identity of database ${name} is not known`);
      made.add(identity);
      address.pathname = `/${name}`;
      if (mode === 'fresh') await migrateEmptyDatabase(address.href);
      vi.stubEnv('DATABASE_URL', address.href);
      return address.href;
    },
    /** Runs `steps` first: they close what the test has opened. */
    remove(steps: Record<string, () => unknown>) {
      // From here on nothing may change the database, also not one of the steps.
      removing = true;
      if (identity) made.delete(identity);
      return cleanUp({
        ...steps,
        // Never initialize the lazy application client during a failed setup.
        'the client of the application': () =>
          (globalThis as { prisma?: { $disconnect(): Promise<void> } }).prisma?.$disconnect(),
        'the database': () => databases.removeAll(),
        'the client of the server': () => server?.end(),
        'the environment': () => vi.unstubAllEnvs(),
      });
    },
  };
}

// A reset must not inherit any rows. Like family-tables, apply the checked-in migrations in
// order: cloning an already migrated database would also copy its old AI budget identity.
async function migrateEmptyDatabase(connectionString: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const migrate = async () => {
    const root = join(process.cwd(), 'prisma/migrations');
    const migrations = readdirSync(root)
      .filter((name) => /^\d+_/.test(name))
      .sort();
    for (const name of migrations) {
      await client.query(readFileSync(join(root, name, 'migration.sql'), 'utf8'));
    }
  };
  await withCleanup(migrate, { connection: () => client.end() });
}

/** Register teardown before setup starts. Only the returned database may be reset wholesale. */
export function useDisposableDatabase() {
  const database = ownDatabase('fresh');
  afterAll(() => database.remove({}), 60_000);
  return database.create;
}
