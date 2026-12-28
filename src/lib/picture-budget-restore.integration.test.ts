// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanUp } from '@/test/disposable-cleanup';
import {
  type Cluster,
  type Database,
  type PaidAiServer,
  PICTURE_MIGRATION,
  run,
  type SiteRole,
  startServer,
} from '@/test/paid-ai-server';
import { openSites, type Version } from '@/test/paid-ai-sites';
import { RETENTION_TABLES } from '../../scripts/backup/retention-tables.mjs';
import { makeSandbox } from '../../scripts/backup/test/helpers.mjs';

// AC-16 (c) of AGE-2098: a copy that the real backup makes while a picture call runs is restored into another
// cluster and into a new database of the same one, by the commands of docs/ops.md. Every writer, the present
// site, the site before PR C and the CLI of both, is refused with its very first statement until `allow`.
// Runs only with CLICKMOJI_BACKUP_INTEGRATION=1 and Docker; the history of git must be complete.
const LINK = 'https://linear.app/example/issue/AGE-1#comment-1';
const DAY = 24 * 60 * 60 * 1000;
const VERSIONS: Version[] = ['present', 'earlier'];
const WRITERS = VERSIONS.flatMap((version) =>
  (['picture', 'text', 'CLI'] as const).map((what) => ({ version, what }))
);
type Writer = (typeof WRITERS)[number];

describe.skipIf(process.env.CLICKMOJI_BACKUP_INTEGRATION !== '1')(
  'paid AI in a restored copy, by the text of docs/ops.md',
  { timeout: 90_000 },
  () => {
    let server: PaidAiServer;
    let sites: Awaited<ReturnType<typeof openSites>>;
    let sandbox: ReturnType<typeof makeSandbox>;
    let source: Database;
    let copy: string;
    let answerRunning: () => void;
    let running: Promise<{ status: number }>;

    const copies = () =>
      readdirSync(sandbox.backupDir)
        .filter((name) => name.endsWith('.dump'))
        .sort();
    const files = () =>
      Object.fromEntries(
        (readdirSync(sandbox.backupDir, { recursive: true, withFileTypes: true }) ?? [])
          .filter((entry) => entry.isFile() && /^clickmoji-/.test(entry.name))
          .map((entry) => join(entry.parentPath, entry.name))
          .map((file) => [file, createHash('sha256').update(readFileSync(file)).digest('hex')])
      );
    async function backup(database: Database) {
      // The names have seconds.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      return run(process.execPath, [sandbox.cli], {
        env: {
          PATH: process.env.PATH,
          TMPDIR: sandbox.tmp,
          // pg_dump runs in another container, not on the host's published loopback port.
          DATABASE_URL: server.commandUrl(database, 'postgres'),
          BACKUP_DIR: sandbox.backupDir,
          BACKUP_STATUS_FILE: sandbox.statusFile,
        },
      });
    }
    const made = async (database: Database) => {
      const result = await backup(database);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return copies().at(-1)!;
    };
    const amounts = (database: Database) =>
      server.sql(database, 'SELECT * FROM ai_monthly_budgets ORDER BY "monthStart"');
    const callsOf = (database: Database) =>
      server.sql<{ state: string; recorded: string | null; reserved: string }>(
        database,
        `SELECT state, "recordedMicroUsd" AS recorded, "reservedMicroUsd" AS reserved
         FROM image_ai_calls ORDER BY number`
      );
    const waitIsOver = (database: Database) =>
      server.sql(database, `UPDATE image_ai_call_place SET "acceptFrom" = timezone('UTC', now())`);
    const inNextMonth = <T>(work: () => Promise<T>) => {
      const now = new Date();
      const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2);
      vi.useFakeTimers({ toFake: ['Date'], now: next });
      return work().finally(() => vi.useRealTimers());
    };

    /** One paid call of this writer; `sent` is how often a provider was asked. */
    async function writes(
      { version, what }: Writer,
      database: Database,
      role: SiteRole = 'owner',
      nextMonth = false
    ) {
      if (what === 'CLI') {
        const { status, sent, stderr } = await sites.importProducts(version, database, {
          role,
          shiftMs: nextMonth ? 32 * DAY : 0,
        });
        return { sent, refused: status !== 0, stderr };
      }
      const site = await sites.site(version, database, role);
      const kind = what === 'picture' ? 'emoji/generate' : 'bulk import';
      const before = sites.asked.mock.calls.length;
      const press = () => site.press(kind);
      const { status, code } = await (nextMonth ? inNextMonth(press) : press());
      return {
        sent: sites.asked.mock.calls.length - before,
        refused: status === 503 && code === undefined,
        busy: code === 'ai_busy',
      };
    }
    const REFUSED = { sent: 0, refused: true };
    /** Every writer is refused with its first statement here; nothing is changed, and the shop works. */
    async function closed(database: Database, writers = WRITERS, role: SiteRole = 'owner') {
      const before = [await amounts(database), await callsOf(database)];
      for (const writer of writers) {
        expect(await writes(writer, database, role), JSON.stringify(writer)).toMatchObject(REFUSED);
      }
      expect([await amounts(database), await callsOf(database)]).toEqual(before);
      for (const version of VERSIONS) {
        expect(await (await sites.site(version, database, role)).shopWorks()).toEqual([200, 200]);
      }
    }

    beforeAll(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'info').mockImplementation(() => {});
      server = await startServer();
      sites = await openSites(server);
      sandbox = makeSandbox({ retentionTables: RETENTION_TABLES as never[] });
      source = await server.create('other');
      await server.migrate(source);
      await server.grantSite(source);
      // The first copy with the marks is made before the first family and the first call.
      await made(source);
      await sites.seed(source);
      const open = await server.command('paid_ai_open "$OWNER_URL"', source);
      expect(open.stdout, open.stderr).toMatch(/^paid AI: older versions are refused/);
      await waitIsOver(source);
      const site = await sites.site('present', source);
      expect((await site.press('emoji/generate')).status).toBe(200);
      expect((await site.press('bulk import')).status).toBe(200);
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      sites.asked.mockImplementationOnce(async () => {
        asked.resolve();
        await answer.promise;
      });
      answerRunning = answer.resolve;
      running = site.press('pending-emoji');
      await Promise.race([asked.promise, running]);
      copy = await made(source);
      expect(await callsOf(source)).toMatchObject([{ state: 'settled' }, { state: 'open' }]);
    }, 120_000);
    afterAll(() =>
      cleanUp({
        'the running call': () => answerRunning?.(),
        sites: () => sites?.close(),
        copies: () => sandbox?.cleanup(),
        server: () => server?.remove(),
      })
    );
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'info').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    describe.each<[string, Cluster]>([
      ['another cluster', 'main'],
      ['a new database of the same cluster', 'other'],
    ])('AC-16 (c) restored into %s', (_name, cluster) => {
      it.each(WRITERS.map((writer) => [writer.version, writer.what] as const))(
        'AC-16 (c) the %s %s is refused as the very first statement, in this and in a new month',
        async (version, what) => {
          const database = await server.restore(cluster, sandbox.backupDir, copy);
          const before = [await amounts(database), await callsOf(database)];
          expect(before[1]).toMatchObject([{ state: 'settled' }, { state: 'open' }]);
          // The new month comes first in one of the two clusters.
          for (const nextMonth of [cluster === 'main', cluster !== 'main']) {
            const result = await writes({ version, what }, database, 'owner', nextMonth);
            expect(result, `next month: ${nextMonth}`).toMatchObject(REFUSED);
          }
          expect([await amounts(database), await callsOf(database)]).toEqual(before);
        }
      );

      it('AC-16 (c) also for a site with a role of its own, while products and lists work', async () => {
        const database = await server.restore(cluster, sandbox.backupDir, copy);
        await server.grantSite(database);
        await closed(database, WRITERS, 'site');
      });
    });

    it('AC-16 (c) the same data on another branch of Neon', async () => {
      const database = await server.create('main');
      const timeline = (id: string) =>
        server.sql(database, `ALTER DATABASE ${database.name} SET neon.timeline_id = '${id}'`);
      await timeline('a1');
      await server.migrate(database);
      await sites.seed(database);
      const text: Writer = { version: 'earlier', what: 'text' };
      expect(await writes(text, database)).toMatchObject({ sent: 1, refused: false });
      await timeline('b2');
      await closed(database);
      await timeline('a1');
      expect(await writes(text, database)).toMatchObject({ sent: 1, refused: false });
    });

    it('AC-16 (c) a copy from before the migration, migrated and stopped', async () => {
      const database = await server.create('main');
      await server.migrate(database, (name) => name < PICTURE_MIGRATION);
      await sites.seed(database);
      await server.migrate(database, (name) => name === PICTURE_MIGRATION);
      const stop = await server.command('paid_ai_stop "$OWNER_URL"', database);
      expect(stop.stdout, stop.stderr).toBe('paid AI: stopped\n');
      await closed(database);
    });

    it('AC-16 (c) the row of the place is missing', async () => {
      const database = await server.restore('main', sandbox.backupDir, copy);
      await server.sql(
        database,
        'SET session_replication_role = replica; DELETE FROM image_ai_call_place'
      );
      await closed(database);
      const allow = await server.command(`paid_ai_allow "$OWNER_URL" '${LINK}'`, database);
      expect([allow.status === 0, allow.stdout]).toEqual([false, '']);
    });

    it('AC-16 (c) allow opens it once, texts at once and pictures after 15 minutes, and the running call is recorded in full', async () => {
      const database = await server.restore('main', sandbox.backupDir, copy);
      const money = await amounts(database);
      for (const [command, reason] of [
        ['paid_ai_open "$OWNER_URL"', 'paid_ai_allow is needed'],
        ['paid_ai_allow "$OWNER_URL"', 'allow needs the https link'],
      ]) {
        const result = await server.command(command, database);
        expect([result.status === 0, result.stdout]).toEqual([false, '']);
        expect(result.stderr).toContain(reason);
      }
      await closed(database, [{ version: 'present', what: 'text' }]);

      const allow = () => server.command(`paid_ai_allow "$OWNER_URL" '${LINK}'`, database);
      const first = await allow();
      expect(first.stdout, first.stderr).toMatch(
        /^paid AI: allowed at .* by https:.*; pictures: from /
      );
      const again = await allow();
      expect([again.status === 0, again.stdout]).toEqual([false, '']);
      expect(await amounts(database)).toEqual(money);
      const [{ wait }] = await server.sql<{ wait: number }>(
        database,
        `SELECT round(extract(epoch FROM "acceptFrom" - "updatedAt"))::int AS wait FROM image_ai_call_place`
      );
      expect(wait).toBe(900);

      const picture: Writer = { version: 'present', what: 'picture' };
      expect(await writes({ version: 'present', what: 'text' }, database)).toMatchObject({
        sent: 1,
      });
      expect(await writes(picture, database)).toMatchObject({ sent: 0, busy: true });
      // The fence came with the copy.
      for (const what of ['picture', 'text', 'CLI'] as const) {
        expect(await writes({ version: 'earlier', what }, database)).toMatchObject(REFUSED);
      }

      // The two minutes of the call that ran in the copy are over long before.
      await waitIsOver(database);
      await server.sql(
        database,
        `UPDATE image_ai_call_place SET "expiresAt" = timezone('UTC', now()) - interval '1 second'`
      );
      expect(await writes(picture, database)).toMatchObject({ sent: 1, busy: false });
      const [, dead, next] = await callsOf(database);
      expect(dead).toEqual({ state: 'unknown', recorded: dead.reserved, reserved: dead.reserved });
      expect(next.state).toBe('settled');
      expect((await amounts(database)).map((row) => row.reservedMicroUsd)).toEqual(['0']);
    });

    it.each([
      ['open', 'paid_ai_open "$OWNER_URL"', false],
      ['stop', 'paid_ai_stop "$OWNER_URL"', false],
      ['allow', `paid_ai_allow "$OWNER_URL" '${LINK}'`, true],
    ])('AC-16 (c) %s waits for a reservation that has begun', async (_name, command, stopped) => {
      const database = await server.create('main');
      await server.migrate(database);
      const writer = new Client({ connectionString: server.urlOf(database) });
      await writer.connect();
      try {
        await writer.query(`INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd")
          VALUES (date_trunc('month', timezone('UTC', now())), 40)`);
        if (stopped) await server.command('paid_ai_stop "$OWNER_URL"', database);
        await writer.query('BEGIN');
        // Where paid AI is stopped only a settlement can have begun.
        await writer.query(
          `UPDATE ai_monthly_budgets SET "reservedMicroUsd" = "reservedMicroUsd" ${stopped ? '-' : '+'} 1`
        );
        let ended = false;
        const result = server.command(command, database).finally(() => (ended = true));
        for (let waiting = 0; waiting === 0;) {
          [{ waiting }] = await server.sql<{ waiting: number }>(
            database,
            `SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`
          );
          expect(ended, 'the command did not wait').toBe(false);
        }
        await writer.query('COMMIT');
        const { status, stderr } = await result;
        expect(status, stderr).toBe(0);
        expect(await amounts(database)).toMatchObject([
          { reservedMicroUsd: stopped ? '39' : '41' },
        ]);
      } finally {
        await writer.end();
      }
    });

    // The last cases go on with the source.
    it('AC-16 (c) the source goes on, also after a restart, and its running call is recorded', async () => {
      answerRunning();
      expect((await running).status).toBe(200);
      expect(await callsOf(source)).toMatchObject([{ state: 'settled' }, { state: 'settled' }]);
      await server.restartOther();
      for (const what of ['text', 'picture', 'CLI'] as const) {
        const result = await writes({ version: 'present', what }, source);
        expect(result, what).toMatchObject({ sent: 1, refused: false });
      }
    });

    it('AC-16 (c) the backup of the restored database refuses beside later copies and passes without them', async () => {
      const later = await made(source);
      const database = await server.restore('main', sandbox.backupDir, copy);
      const allow = await server.command(`paid_ai_allow "$OWNER_URL" '${LINK}'`, database);
      expect(allow.status, allow.stderr).toBe(0);
      const kept = files();
      expect(copies()).toContain(later);
      const refused = await backup(database);
      expect(refused.status).not.toBe(0);
      expect(refused.stdout).toMatch(/учёт вызовов картинок нарушен/);
      expect(files()).toEqual(kept);

      // As docs/ops.md says: the younger copy goes out with its record, and is kept.
      const apart = join(sandbox.root, 'apart');
      mkdirSync(apart);
      const record = `${later}.json`;
      renameSync(join(sandbox.backupDir, later), join(apart, later));
      renameSync(join(sandbox.backupDir, 'meta', record), join(apart, record));
      await made(database);
      const now = files();
      for (const [file, hash] of Object.entries(kept)) {
        if (file.includes(later)) continue;
        expect(now[file], file).toBe(hash);
      }
      const hashOf = (file: string) =>
        createHash('sha256')
          .update(readFileSync(join(apart, file)))
          .digest('hex');
      expect(hashOf(later)).toBe(kept[join(sandbox.backupDir, later)]);
      expect(hashOf(record)).toBe(kept[join(sandbox.backupDir, 'meta', record)]);
    });
  }
);
