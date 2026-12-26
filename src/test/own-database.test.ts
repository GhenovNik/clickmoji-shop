// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openFamilyDatabase, url } from './family-harness';
import { inOwnDatabase, ownDatabase } from './own-database';
import { acceptPictures, emptyPictureAccount } from './picture-account';

const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'src/lib'],
  { encoding: 'utf8' }
)
  .split('\n')
  .filter((file) => /\/own-variants[^/]*\.integration\.test\.ts$/.test(file));

describe('the database tests of own variants', () => {
  it('are found', () => expect(files.length).toBeGreaterThanOrEqual(7));

  it.each(files)('%s empties and changes only a database that it has made itself', (file) => {
    const text = readFileSync(file, 'utf8');
    expect(text.match(/openFamilyDatabase\([^)]*\)+/g)).toEqual([
      'openFamilyDatabase(await database.create())',
    ]);
    expect(text).toMatch(/afterAll\(\(\) =>\s+database\.remove\(/);
    // `url` is the given database: it only tells whether the file runs.
    expect(text.match(/(?<!database)[^\w./'-]url\b/g)).toHaveLength(2);
    expect(text).not.toMatch(/OR REPLACE|IF (NOT )?EXISTS|CASCADE|INTEGRATION_DATABASE_URL/);
  });
});

// Opt-in like every database test: INTEGRATION_DATABASE_URL names the migrated database to copy.
describe.skipIf(!url)('a database of one test file', () => {
  let maintenance: pg.Client;
  beforeAll(async () => {
    const address = new URL(url!);
    address.pathname = '/postgres';
    maintenance = new pg.Client({ connectionString: address.href });
    await maintenance.connect();
  });
  afterAll(() => maintenance?.end());
  const names = async () =>
    (await maintenance.query('SELECT datname FROM pg_database ORDER BY 1')).rows;

  it('is a copy that can be emptied, and only it goes', async () => {
    const before = await names();
    const database = ownDatabase();
    const address = await database.create();
    expect(process.env.DATABASE_URL).toBe(address);
    expect(address).not.toBe(url);
    const h = openFamilyDatabase(address);
    await h.seedPeople();
    expect(await names()).toHaveLength(before.length + 1);
    await database.remove({ 'the client': () => h.db.$disconnect() });
    expect(await names()).toEqual(before);
  });

  it('AC-17 lets the account of pictures be changed until its removal begins', async () => {
    const database = ownDatabase();
    const h = openFamilyDatabase(await database.create());
    const place = () => h.db.$queryRaw`SELECT * FROM image_ai_call_place`;
    let refused: unknown[] = [];
    let before: unknown;
    let after: unknown;
    try {
      await emptyPictureAccount(h.db);
      await acceptPictures(h.db);
      expect(await place()).toMatchObject([{ id: 1, fenced: true }]);
    } finally {
      await database.remove({
        // The database is still there and is the same one.
        'late changes': async () => {
          before = await place();
          refused = await Promise.all(
            [emptyPictureAccount, acceptPictures].map((change) =>
              change(h.db).then(
                () => 'changed',
                (error: Error) => error.message
              )
            )
          );
          after = await place();
        },
        'the client': () => h.db.$disconnect(),
      });
    }
    const message = 'This fixture changes only a database that this test file has made';
    expect(refused).toEqual([message, message]);
    expect(after).toEqual(before);
  });

  it('AC-17 goes only after a transaction that changes it, and the change is kept', async () => {
    const database = ownDatabase();
    const h = openFamilyDatabase(await database.create());
    const events: string[] = [];
    const started = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    // The last statement of the helper waits for the row that this other connection holds.
    await acceptPictures(h.db);
    const holder = h.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM image_ai_call_place FOR UPDATE`;
      started.resolve();
      await written.promise;
    });
    await started.promise;
    const change = acceptPictures(h.db).then(() => events.push('changed'));
    await vi.waitFor(async () => {
      const { rows } = await maintenance.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [new URL(process.env.DATABASE_URL!).pathname.slice(1)]
      );
      expect(rows).toHaveLength(1);
    });
    const removal = database.remove({
      'the step': () => events.push('step'),
      'the client': () => h.db.$disconnect(),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);
    written.resolve();
    await Promise.all([holder, change, removal]);
    expect(events).toEqual(['changed', 'step']);
  });

  it('AC-17 goes only after a transaction that fails, and its change is rolled back', async () => {
    const database = ownDatabase();
    const h = openFamilyDatabase(await database.create());
    await acceptPictures(h.db);
    const place = () => h.db.$queryRaw`SELECT * FROM image_ai_call_place`;
    const before = await place();
    const changed = Promise.withResolvers<void>();
    const failing = Promise.withResolvers<void>();
    const change = inOwnDatabase(h.db, async (tx) => {
      await tx.$executeRaw`UPDATE image_ai_call_place SET "acceptFrom" = NULL`;
      changed.resolve();
      await failing.promise;
    });
    const refused = expect(change).rejects.toThrow('broken change');
    await changed.promise;
    let after: unknown;
    const removal = database.remove({
      'the step': async () => (after = await place()),
      'the client': () => h.db.$disconnect(),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(after).toBeUndefined();
    failing.reject(new Error('broken change'));
    await Promise.all([refused, removal]);
    expect(after).toEqual(before);
  });

  it('goes too when the setup breaks after its creation, or a step of the cleanup fails', async () => {
    const before = await names();
    const database = ownDatabase();
    await database.create();
    const failing = () => {
      throw new Error('broken step');
    };
    await expect(database.remove({ 'a step': failing })).rejects.toThrow('a step: broken step');
    expect(await names()).toEqual(before);
  });

  // The server waits five seconds for the connection to the copied database before it refuses.
  it('removes nothing when the creation was refused', { timeout: 20_000 }, async () => {
    const guest = new pg.Client({ connectionString: url });
    await guest.connect();
    const before = await names();
    const database = ownDatabase();
    try {
      await expect(database.create()).rejects.toThrow('was not confirmed');
      await database.remove({});
      expect(await names()).toEqual(before);
    } finally {
      await guest.end();
    }
  });
});
