import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { ownDatabase } from './own-database';

export const people = `
  INSERT INTO users (id, email, "updatedAt") VALUES
    ('a', 'a@example.test', now()), ('b', 'b@example.test', now());`;
export const catalog = `
  INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
    VALUES ('c','Fruit','Fruit','',1,now());
  INSERT INTO products (id,name,"nameEn",emoji,"categoryId","updatedAt")
    VALUES ('p','Apple','Apple','','c',now());
  INSERT INTO product_variants (id,name,"nameEn",emoji,"productId","updatedAt")
    VALUES ('v','Red','Red','','p',now());`;

// Copy the migrated database as supplied, including any regression. Replaying migrations
// from disk here would silently repair a broken constraint in the integration fixture.
export function ruleDatabase(seed: string, scope: 'file' | 'test' = 'file') {
  // A real COMMIT (including a missing rejection) cannot be undone by afterEach.
  const setup = scope === 'test' ? beforeEach : beforeAll;
  const teardown = scope === 'test' ? afterEach : afterAll;
  let own: ReturnType<typeof ownDatabase>;
  let db: Client;
  let peer: Client;
  teardown(() => own.remove({ main: () => db?.end(), peer: () => peer?.end() }));
  setup(async () => {
    own = ownDatabase();
    const connectionString = await own.create();
    db = new Client({ connectionString });
    peer = new Client({ connectionString });
    await db.connect();
    await peer.connect();
    await db.query(seed);
  });
  beforeEach(async () => {
    await db.query("BEGIN; SET LOCAL lock_timeout = '2s'");
    await peer.query("BEGIN; SET LOCAL lock_timeout = '2s'");
  });
  if (scope === 'file') {
    afterEach(async () => {
      await Promise.all([db.query('ROLLBACK'), peer.query('ROLLBACK')]);
    });
  }

  const sql = (text: string, values?: unknown[]) => db.query(text, values);
  const other = (text: string) => peer.query(text);
  const rows = async (text: string) => (await sql(text)).rows;
  // Roll back the statement even when it was supposed to fail: PostgreSQL aborts the
  // transaction on an error and the next assertion must not get a spurious 25P02.
  async function refuses(text: string, code = '23514', values?: unknown[]) {
    await sql('SAVEPOINT probe');
    await expect(sql(text, values)).rejects.toMatchObject({ code });
    await sql('ROLLBACK TO probe; RELEASE probe');
  }
  return { sql, other, rows, refuses };
}
