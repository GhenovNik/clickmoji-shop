// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { catalog, people } from '@/test/db-rules';
import { withCleanup } from '@/test/disposable-cleanup';
import { disposableDatabases } from '@/test/disposable-databases';
import { ownDatabase } from '@/test/own-database';

const seed = `${people}${catalog}
  INSERT INTO families (id,name) VALUES ('f','Home');
  INSERT INTO family_members ("userId","familyId") VALUES ('a','f');
  SET LOCAL clickmoji.family_product_write='f';
  INSERT INTO products (id,name,"nameEn",emoji,"categoryId","familyId","isGlobal","updatedAt")
    VALUES ('private','Jam','Jam','','c','f',false,now());
  INSERT INTO list_histories (id,"listName","userId") VALUES ('h','List','a');
  INSERT INTO list_history_items (id,"historyId","productName","productEmoji","categoryName","addedAt")
    VALUES ('item','h','Pear','','Fruit',now());
  INSERT INTO emoji_library_items (id,name,source,"updatedAt","imageUrl")
    VALUES ('emoji','Pear','batch',now(),'https://utfs.io/f/live');
  INSERT INTO stored_image_files (key,state) VALUES ('gone','deleted'),('live','active');
  UPDATE image_ai_call_place SET fenced=true, "openedFor"=ai_database_identity();
  INSERT INTO ai_monthly_budgets ("monthStart","spentMicroUsd") VALUES ('2026-01-01',6);
  INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state,"ownerHash")
    VALUES ('one',1,'2026-01-01','personal',10,'open',image_ai_owner_hash('a'));
  INSERT INTO personal_emoji_attempts (id,"userId","requestDigest","monthStart",outcome)
    VALUES ('one','a',repeat('a',64),'2026-01-01','running');
  UPDATE image_ai_calls SET state='settled',"recordedMicroUsd"=6;`;

// Compare data, not dump text or the names of the objects that enforce it.
const tables = [
  'families',
  'family_members',
  'products',
  'product_variants',
  'categories',
  'list_history_items',
  'emoji_library_items',
  'stored_image_files',
  'image_ai_call_place',
  'ai_monthly_budgets',
  'image_ai_calls',
  'personal_emoji_attempts',
];
const snapshot =
  tables
    .map((table) => `SELECT '${table}' AS source, to_jsonb(t)::text AS data FROM ${table} t`)
    .join(' UNION ALL ') + ' ORDER BY source, data';

const images = [
  'products',
  'product_variants',
  'categories',
  'list_history_items',
  'emoji_library_items',
];
const immediate = [
  ...images.map((table) => [
    `image in ${table}`,
    // A private product would be refused for the wrong reason (family write scope).
    `UPDATE ${table} SET "${table === 'list_history_items' ? 'productImageUrl' : 'imageUrl'}"='https://utfs.io/f/gone'
      ${table === 'products' ? "WHERE id='p'" : ''}`,
  ]),
  ['private product', `DELETE FROM products WHERE id='private'`],
  ['private variant', `UPDATE product_variants SET "productId"='private'`],
  ['fence', 'UPDATE image_ai_call_place SET fenced=false'],
  ['call', 'DELETE FROM image_ai_calls'],
  ['attempt owner', `UPDATE personal_emoji_attempts SET "userId"='b'`],
  ['month', 'DELETE FROM ai_monthly_budgets'],
  ...['image_ai_call_place', 'image_ai_calls', 'personal_emoji_attempts', 'ai_monthly_budgets'].map(
    (table) => [`truncate ${table}`, `TRUNCATE ${table}`]
  ),
];
const deferred = [
  ['excess cost', `UPDATE image_ai_calls SET "recordedMicroUsd"=7`],
  [
    'missing attempt',
    `INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state,"ownerHash")
    VALUES ('two',2,'2026-01-01','personal',10,'open',image_ai_owner_hash('b'))`,
  ],
  [
    'missing call',
    `INSERT INTO personal_emoji_attempts (id,"userId","requestDigest","monthStart",outcome)
    VALUES ('two','b',repeat('b',64),'2026-01-01','running')`,
  ],
  ['live account', 'DELETE FROM personal_emoji_attempts'],
];

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('restored data', () => {
  const own = ownDatabase();
  let source: Client;
  let url: URL;
  let dump: Buffer;
  const local = () => ({
    NODE_ENV: process.env.NODE_ENV,
    TMPDIR: process.env.TMPDIR,
    PATH: process.env.PATH,
    PGHOST: url.hostname,
    PGPORT: url.port,
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
  });
  afterAll(() => own.remove({ source: () => source?.end() }));
  beforeAll(async () => {
    url = new URL(await own.create());
    source = new Client({ connectionString: url.href });
    await source.connect();
    await source.query(`BEGIN; ${seed} COMMIT`);
    dump = execFileSync('pg_dump', ['-w', '--format=custom', url.pathname.slice(1)], {
      env: local(),
    });
  });

  // A mutation can make even a forbidden COMMIT succeed. Never reuse that database.
  async function restored(probe: (db: Client) => Promise<void>) {
    const copies = disposableDatabases(source, `restore_${randomUUID().slice(0, 8)}`);
    let db: Client;
    await withCleanup(
      async () => {
        const name = await copies.create('template0');
        execFileSync(
          'pg_restore',
          ['-w', '--exit-on-error', '--no-owner', '--no-privileges', '-d', name],
          {
            env: local(),
            input: dump,
          }
        );
        db = new Client({ connectionString: new URL(`/${name}`, url).href });
        await db.connect();
        expect((await db.query(snapshot)).rows).toEqual((await source.query(snapshot)).rows);
        await probe(db);
      },
      { client: () => db?.end(), copy: () => copies.removeAll() }
    );
  }

  it.each([
    ...immediate.map(([name, change]) => ({ name, change, atCommit: false })),
    ...deferred.map(([name, change]) => ({ name, change, atCommit: true })),
  ])('protects $name after restore', async ({ change, atCommit }) => {
    await restored(async (db) => {
      await db.query('BEGIN');
      if (atCommit) await db.query(change);
      await expect(db.query(atCommit ? 'COMMIT' : change)).rejects.toMatchObject({ code: '23514' });
      if (!atCommit) await db.query('ROLLBACK');
      expect((await db.query(snapshot)).rows).toEqual((await source.query(snapshot)).rows);
    });
  });
  it('ends only the departing family after restore', async () => {
    await restored(async (db) => {
      await db.query(`DELETE FROM family_members WHERE "userId"='a'`);
      expect((await db.query('SELECT id FROM families')).rows).toEqual([]);
      expect((await db.query('SELECT id FROM products')).rows).toEqual([{ id: 'p' }]);
    });
  });
});
