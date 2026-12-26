// @vitest-environment node
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanUp } from '@/test/disposable-cleanup';
import {
  type Database,
  type PaidAiServer,
  type SiteRole,
  startServer,
} from '@/test/paid-ai-server';
import { openSites, PICTURES, type Press, TEXTS } from '@/test/paid-ai-sites';

// AC-16 (a) and (b) of AGE-2098: `open` and `close` of docs/ops.md, taken from its text, and the site of
// `master` before the accounting of picture calls, taken from the history of git, on the same database.
// Runs only with CLICKMOJI_BACKUP_INTEGRATION=1 and Docker; the history of git must be complete.
const TIME = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ';
const OPENED = new RegExp(`^paid AI: older versions are refused; pictures: from ${TIME}\\n$`);
const ROLES: SiteRole[] = ['owner', 'site'];
const MONTH = `date_trunc('month', timezone('UTC', now()))`;

describe.skipIf(process.env.CLICKMOJI_BACKUP_INTEGRATION !== '1')(
  'open and close of picture calls, by the text of docs/ops.md',
  { timeout: 60_000 },
  () => {
    let server: PaidAiServer;
    let sites: Awaited<ReturnType<typeof openSites>>;
    let template: Database;

    beforeAll(async () => {
      server = await startServer();
      sites = await openSites(server);
      template = await server.create('main');
      await server.migrate(template);
      await server.grantSite(template);
      await sites.seed(template);
    }, 120_000);
    afterAll(() => cleanUp({ sites: () => sites?.close(), server: () => server?.remove() }));
    beforeEach(() => {
      sites.asked.mockReset().mockImplementation(async () => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'info').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** A database as the migration leaves it: paid AI is allowed in it, and pictures are closed. */
    async function migrated() {
      const database = await server.create('main', template);
      await server.sql(
        database,
        'UPDATE image_ai_call_place SET "openedFor" = ai_database_identity()'
      );
      return database;
    }
    const stateOf = async (database: Database) =>
      (
        await server.sql(
          database,
          `SELECT (SELECT json_agg(p) FROM image_ai_call_place p) AS place,
                  (SELECT json_agg(m ORDER BY "monthStart") FROM ai_monthly_budgets m) AS months,
                  (SELECT json_agg(c ORDER BY number) FROM image_ai_calls c) AS calls,
                  (SELECT count(*)::int FROM pg_auth_members
                   WHERE roleid = 'site'::regrole AND set_option) AS memberships`
        )
      )[0];
    const month = async (database: Database) =>
      (
        await server.sql<{ reserved: number; spent: number }>(
          database,
          `SELECT COALESCE(sum("reservedMicroUsd"), 0)::int AS reserved,
                  COALESCE(sum("spentMicroUsd"), 0)::int AS spent FROM ai_monthly_budgets`
        )
      )[0];
    const placeOf = async (database: Database) =>
      (
        await server.sql<{ fenced: boolean; wait: number | null }>(
          database,
          `SELECT fenced, round(extract(epoch FROM "acceptFrom" - "updatedAt"))::int AS wait
           FROM image_ai_call_place`
        )
      )[0];
    const waitIsOver = (database: Database) =>
      server.sql(database, `UPDATE image_ai_call_place SET "acceptFrom" = timezone('UTC', now())`);
    const open = (database: Database, role: string | null, minutes = '') =>
      server.command(`paid_ai_open "$OWNER_URL" ${minutes}`, database, { role });

    describe.each(ROLES)('AC-16 (a) the site connects as `%s`', (role) => {
      it('AC-16 (a) open works once, and close and open work again', async () => {
        const database = await migrated();
        const before = await stateOf(database);
        const first = await open(database, role);
        expect(first.stderr).toBe('');
        expect(first.stdout).toMatch(OPENED);
        expect(await placeOf(database)).toEqual({ fenced: true, wait: 900 });
        const opened = await stateOf(database);
        // The tries of the proof and the membership that they needed are gone.
        expect({ ...opened, place: before.place }).toEqual(before);

        const again = await open(database, role);
        expect([again.status === 0, again.stdout]).toEqual([false, '']);
        expect(again.stderr).toContain('pictures are opened already; nothing was changed');
        expect(await stateOf(database)).toEqual(opened);

        const closed = await server.command('paid_ai_close "$OWNER_URL"', database, { role });
        expect([closed.stderr, closed.stdout]).toEqual(['', 'paid AI: pictures closed\n']);
        expect(await placeOf(database)).toEqual({ fenced: true, wait: null });
        expect((await open(database, role, '45')).stdout).toMatch(OPENED);
        expect(await placeOf(database)).toEqual({ fenced: true, wait: 2700 });
      });

      const guard = (when: string) => `
        DROP TRIGGER guard_ai_monthly_budget ON ai_monthly_budgets;
        CREATE TRIGGER guard_ai_monthly_budget AFTER ${when} EXECUTE FUNCTION guard_ai_monthly_budget()`;
      it.each([
        [
          'the trigger is missing',
          'DROP TRIGGER guard_ai_monthly_budget ON ai_monthly_budgets',
          'NOT refused in a new month',
        ],
        [
          'the trigger is disabled',
          'ALTER TABLE ai_monthly_budgets DISABLE TRIGGER guard_ai_monthly_budget',
          'NOT refused in a new month',
        ],
        [
          'the trigger lets a new month pass',
          guard('UPDATE ON ai_monthly_budgets FOR EACH ROW'),
          'NOT refused in a new month',
        ],
        [
          'the trigger lets the present month pass',
          guard('INSERT ON ai_monthly_budgets FOR EACH ROW'),
          'NOT refused in the present month',
        ],
        [
          'the trigger lets the role of the site pass',
          guard(
            `INSERT OR UPDATE ON ai_monthly_budgets FOR EACH ROW WHEN (current_user <> '${role}')`
          ),
          'NOT refused in a new month',
        ],
        [
          'something else refuses',
          `ALTER TABLE ai_monthly_budgets ADD CONSTRAINT other CHECK ("reservedMicroUsd" = 0)`,
          'violates check constraint "other"',
        ],
        [
          'the role has no right to the month',
          `REVOKE ALL ON ai_monthly_budgets FROM ${role}`,
          'permission denied',
        ],
        [
          'the database begins with REPEATABLE READ',
          `DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET default_transaction_isolation = ''repeatable read''',
             current_database()); END $$`,
          'only in READ COMMITTED',
        ],
        [
          'the row of the place is missing',
          `SET session_replication_role = replica; DELETE FROM image_ai_call_place`,
          'the row of the place is missing',
        ],
        [
          'allow is needed',
          `UPDATE image_ai_call_place SET "openedFor" = 'another/database/'`,
          'paid_ai_allow is needed',
        ],
        [
          'paid AI was stopped',
          `UPDATE image_ai_call_place SET "openedFor" = NULL`,
          'paid_ai_allow is needed',
        ],
      ])('AC-16 (a) open changes nothing when %s', async (_name, broken, reason) => {
        const database = await migrated();
        await server.sql(database, broken);
        const before = await stateOf(database);
        const result = await open(database, role);
        expect([result.status === 0, result.stdout]).toEqual([false, '']);
        expect(result.stderr).toContain(reason);
        expect(await stateOf(database)).toEqual(before);
      });

      it('AC-16 (a) open waits for a reservation that has begun, and gives up after ten seconds', async () => {
        const [short, long] = await Promise.all([migrated(), migrated()]);
        const writer = async (database: Database) => {
          const client = new Client({ connectionString: server.urlOf(database, role) });
          await client.connect();
          await client.query('BEGIN');
          await client.query(
            `INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd") VALUES (${MONTH}, 7)`
          );
          return client;
        };
        const waiting = async (database: Database) => {
          for (;;) {
            const [{ n }] = await server.sql<{ n: number }>(
              database,
              `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
               WHERE NOT l.granted AND d.datname = current_database()`
            );
            if (n > 0) return;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        };
        const [one, two] = await Promise.all([writer(short), writer(long)]);
        try {
          const results = [open(short, role), open(long, role)];
          await Promise.all([waiting(short), waiting(long)]);
          await one.query('COMMIT');
          expect((await results[0]).stdout).toMatch(OPENED);
          expect(await month(short)).toEqual({ reserved: 7, spent: 0 });
          const late = await results[1];
          expect([late.status === 0, late.stdout]).toEqual([false, '']);
          expect(late.stderr).toContain('lock timeout');
          await two.query('COMMIT');
          expect(await placeOf(long)).toEqual({ fenced: false, wait: null });
        } finally {
          await Promise.allSettled([one.end(), two.end()]);
        }
      });

      it('AC-16 (a) a close during a call: it is recorded, and no picture begins after it', async () => {
        const database = await migrated();
        expect((await open(database, role)).stdout).toMatch(OPENED);
        const present = await sites.site('present', database, role);
        const presses = await Promise.all(PICTURES.map((kind) => present.ready(kind)));
        for (const press of presses) {
          expect(await press()).toEqual({ status: 503, code: 'ai_busy' });
        }
        expect(sites.asked).not.toHaveBeenCalled();
        await waitIsOver(database);

        const { asked, answer } = heldGoogle();
        const running = presses[0]();
        await Promise.race([asked, running]);
        const close = await server.command('paid_ai_close "$OWNER_URL"', database, { role });
        expect(close.stdout).toBe('paid AI: pictures closed\n');
        answer();
        expect((await running).status).toBe(200);
        expect(await month(database)).toEqual({ reserved: 0, spent: expect.any(Number) });
        expect((await month(database)).spent).toBeGreaterThan(0);
        sites.asked.mockClear();
        for (const press of presses) {
          expect(await press()).toEqual({ status: 503, code: 'ai_busy' });
        }
        expect(sites.asked).not.toHaveBeenCalled();
        expect((await present.press('bulk import')).status).toBe(200);
      });

      it('AC-16 (a) the rights of the site are read, named and given', async () => {
        const database = await migrated();
        const tables = `image_ai_call_place, image_ai_calls, personal_emoji_attempts,
          personal_emoji_drafts, personal_emojis`;
        await server.sql(
          database,
          `REVOKE ALL ON ${tables} FROM ${role};
           REVOKE EXECUTE ON FUNCTION image_ai_owner_hash(text) FROM PUBLIC, ${role}`,
          'owner'
        );
        const before = await stateOf(database);
        const rights = () => server.command('paid_ai_rights "$OWNER_URL"', database, { role });
        const missing = await rights();
        expect([missing.status === 0, missing.stdout]).toEqual([false, '']);
        for (const right of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          for (const table of tables.split(/,\s+/)) {
            expect(missing.stderr).toContain(`${right} on ${table}`);
          }
        }
        expect(missing.stderr).toContain('EXECUTE on public.image_ai_owner_hash(text)');
        const given = await server.command('paid_ai_grant "$OWNER_URL"', database, { role });
        expect([given.stderr, given.stdout]).toEqual(['', `paid AI: rights given to ${role}\n`]);
        const proven = await rights();
        expect([proven.stderr, proven.stdout]).toEqual([
          '',
          `paid AI: the role ${role} can use the account of picture calls\n`,
        ]);
        expect(await stateOf(database)).toEqual(before);
        // And they are enough for the site.
        await open(database, role);
        await waitIsOver(database);
        const present = await sites.site('present', database, role);
        for (const kind of PICTURES) expect((await present.press(kind)).status, kind).toBe(200);
      });
    });

    it.each([
      ['no minutes', "''", 'owner', null],
      ['less than 15 minutes', '14', 'owner', 'open needs 15 minutes or more'],
      ['minutes that are no number', "'15; DROP'", 'owner', 'open needs 15 minutes or more'],
      ['no role of the site', '', null, 'open needs RUNTIME_ROLE'],
      ['a role that does not exist', '', 'nobody', 'open needs RUNTIME_ROLE'],
    ])('AC-16 (a) open with %s', async (_name, minutes, role, reason) => {
      const database = await migrated();
      const before = await stateOf(database);
      const result = await open(database, role, minutes);
      if (reason === null) {
        expect(result.stdout).toMatch(OPENED);
        return;
      }
      expect([result.status === 0, result.stdout]).toEqual([false, '']);
      expect(result.stderr).toContain(reason);
      expect(await stateOf(database)).toEqual(before);
    });

    it('AC-16 (a) nothing is said when the database cannot be reached', async () => {
      const nowhere: Database = { cluster: 'main', name: 'no_such_database' };
      const commands = ['open', 'close', 'rights', 'grant', 'state'];
      for (const result of await Promise.all(
        commands.map((name) => server.command(`paid_ai_${name} "$OWNER_URL"`, nowhere))
      )) {
        expect([result.status === 0, result.stdout]).toEqual([false, '']);
      }
    });

    it('FR-6 the owner sees the month without a name, a text or an id', async () => {
      const database = await migrated();
      const state = async () => {
        const result = await server.command('paid_ai_state "$OWNER_URL"', database);
        expect(result.stderr).toBe('');
        return result.stdout.trim().split('\n');
      };
      const none = ['open', 'settled', 'unknown', 'cancelled'].map((name) => `calls ${name}: 0`);
      expect(await state()).toEqual([
        'all pictures: recorded $0.000000, still open $0.000000',
        'personal pictures: recorded $0.000000, still open $0.000000',
        ...none.toSorted(),
        'pictures: closed; there was no open yet',
        'place: free',
      ]);
      await open(database, 'owner');
      expect((await state()).at(-2)).toMatch(
        new RegExp(`^pictures: accepted from ${TIME}; older versions are refused$`)
      );
      await server.sql(
        database,
        `BEGIN;
         INSERT INTO ai_monthly_budgets ("monthStart", "spentMicroUsd") VALUES (${MONTH}, 3000000);
         INSERT INTO image_ai_calls ("callId", number, "monthStart", kind, "reservedMicroUsd", state, "ownerHash")
         VALUES ('secret-1', 1, ${MONTH}, 'other', 1000000, 'open', NULL),
           ('secret-2', 2, ${MONTH}, 'personal', 1975536, 'open', image_ai_owner_hash('anna')),
           ('secret-3', 3, ${MONTH}, 'personal', 1975536, 'open', image_ai_owner_hash('anna')),
           ('secret-4', 4, ${MONTH} - interval '1 month', 'other', 5000000, 'open', NULL);
         INSERT INTO personal_emoji_attempts (id, "userId", "requestDigest", "monthStart", outcome)
         SELECT 'secret-' || n, 'anna', repeat('0', 64), ${MONTH}, 'running' FROM generate_series(2, 3) n;
         UPDATE image_ai_calls SET state = 'unknown', "recordedMicroUsd" = 1000000, "finishedAt" = now() WHERE number = 1;
         UPDATE image_ai_calls SET state = 'settled', "recordedMicroUsd" = 35220, "finishedAt" = now() WHERE number = 2;
         UPDATE image_ai_call_place SET "callId" = 'secret-3', "expiresAt" = '2030-01-02 03:04:05', "acceptFrom" = '2026-01-01';
         COMMIT`
      );
      expect(await state()).toEqual([
        'all pictures: recorded $1.035220, still open $1.975536',
        'personal pictures: recorded $0.035220, still open $1.975536',
        'calls cancelled: 0',
        'calls open: 1',
        'calls settled: 1',
        'calls unknown: 1',
        'pictures: accepted; older versions are refused',
        'place: taken until 2030-01-02T03:04:05Z',
      ]);
      await server.sql(database, `UPDATE image_ai_call_place SET "openedFor" = NULL`);
      expect((await state()).at(-2)).toContain('refused, paid AI is not allowed in this database');
    });

    /** Google answers when the test says so. */
    function heldGoogle() {
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      sites.asked.mockImplementationOnce(async () => {
        asked.resolve();
        await answer.promise;
      });
      return { asked: asked.promise, answer: answer.resolve };
    }

    describe.each(ROLES)(
      'AC-16 (b) the site of master before PR C, which connects as `%s`',
      (role) => {
        const ALL: Press[] = [...PICTURES, ...TEXTS, 'a picture of a visitor'];
        const HOSTS = ['clickmoji-shop.vercel.app', 'clickmoji-shop-earlier.vercel.app'];

        it('AC-16 (b) works before open; after open, close and a return it pays nothing', async () => {
          const database = await migrated();
          const earlier = await sites.site('earlier', database, role);
          const present = await sites.site('present', database, role);
          const refused = async () => {
            const before = await stateOf(database);
            sites.asked.mockClear();
            for (const kind of ALL) {
              for (const host of HOSTS) {
                const { status } = await earlier.press(kind, host);
                // A visitor has no paid AI in any version.
                expect(status, kind).toBe(kind.endsWith('visitor') ? 403 : 503);
              }
            }
            expect(sites.asked).not.toHaveBeenCalled();
            const command = await sites.importProducts('earlier', database, { role });
            expect([command.status === 0, command.sent]).toEqual([false, 0]);
            expect(await stateOf(database)).toEqual(before);
            expect(await earlier.shopWorks()).toEqual([200, 200]);
          };

          for (const kind of [...PICTURES, 'bulk import', 'a text of a person'] as Press[]) {
            sites.asked.mockClear();
            expect((await earlier.press(kind)).status, kind).toBe(200);
            expect(sites.asked, kind).toHaveBeenCalledTimes(1);
          }
          const command = await sites.importProducts('earlier', database, { role });
          expect([command.status, command.sent], command.stderr).toEqual([0, 1]);
          sites.asked.mockClear();
          // The present site draws nothing yet, and its texts work.
          for (const kind of PICTURES) {
            expect(await present.press(kind)).toEqual({ status: 503, code: 'ai_busy' });
          }
          expect(sites.asked).not.toHaveBeenCalled();
          expect((await present.press('a text of a person')).status).toBe(200);

          // A picture and a text of the earlier site have begun when the fence comes.
          const held = [heldGoogle(), heldGoogle()];
          const start = await month(database);
          const picture = earlier.press('emoji/generate');
          await Promise.race([held[0].asked, picture]);
          const text = earlier.press('a text of a person');
          await Promise.race([held[1].asked, text]);
          expect((await month(database)).reserved).toBeGreaterThan(0);
          expect((await open(database, role)).stdout).toMatch(OPENED);
          await refused();
          for (const { answer } of held) answer();
          expect([(await picture).status, (await text).status]).toEqual([200, 200]);
          const end = await month(database);
          expect(end.reserved).toBe(start.reserved);
          expect(end.spent).toBeGreaterThan(start.spent);
          const [{ early }] = await server.sql<{ early: boolean }>(
            database,
            `SELECT timezone('UTC', now()) < "acceptFrom" AS early FROM image_ai_call_place`
          );
          expect(early, 'it has ended before the first picture is accepted').toBe(true);

          await waitIsOver(database);
          await refused();
          for (const kind of [...PICTURES, 'bulk import', 'a text of a person'] as Press[]) {
            expect((await present.press(kind)).status, kind).toBe(200);
          }
          const now = await sites.importProducts('present', database, { role });
          expect([now.status, now.sent], now.stderr).toEqual([0, 1]);

          const close = await server.command('paid_ai_close "$OWNER_URL"', database, { role });
          expect(close.stdout).toBe('paid AI: pictures closed\n');
          await refused();
          // It comes back later, on a new connection.
          const back = await sites.site('earlier', database, role);
          sites.asked.mockClear();
          expect((await back.press('emoji/generate')).status).toBe(503);
          expect((await back.press('bulk import')).status).toBe(503);
          expect(sites.asked).not.toHaveBeenCalled();
        }, 120_000);
      }
    );
  }
);
