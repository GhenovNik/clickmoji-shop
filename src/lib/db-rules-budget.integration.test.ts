// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { people, ruleDatabase } from '@/test/db-rules';

const month = `'2026-01-01'`;
const call = `INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state)`;
const open = `${call} VALUES ('one',1,${month},'other',10,'open')`;
const personal = `INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state,"ownerHash")
  VALUES ('one',1,${month},'personal',10,'open',image_ai_owner_hash('a'))`;
const attempt = `INSERT INTO personal_emoji_attempts (id,"userId","requestDigest","monthStart",outcome)
  VALUES ('one','a',repeat('a',64),${month},'running')`;
const pair = `${personal}; ${attempt}`;
const settle = `UPDATE image_ai_calls SET state='settled',"recordedMicroUsd"=6`;
const budget = `INSERT INTO ai_monthly_budgets ("monthStart","spentMicroUsd") VALUES (${month},6)`;
const reserve = `INSERT INTO ai_monthly_budgets ("monthStart","reservedMicroUsd") VALUES (${month},1)`;
const enable = `UPDATE image_ai_call_place SET "openedFor"=ai_database_identity()`;
const close = `UPDATE image_ai_call_place SET "openedFor"=NULL`;

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('picture ledger', () => {
  const { sql, other, rows, refuses } = ruleDatabase(people, 'test');
  const rejectCommit = () => expect(sql('COMMIT')).rejects.toMatchObject({ code: '23514' });

  it('binds calls to this cluster, database, timeline and UTF-8 owner', async () => {
    await sql(`SET LOCAL neon.timeline_id='branch'`);
    const [identity] = await rows(`SELECT ai_database_identity() AS actual,
      (SELECT system_identifier::text FROM pg_control_system()) AS cluster,
      "openedFor" AS original, image_ai_owner_hash('ёж') AS owner FROM image_ai_call_place`);
    const [cluster, database, timeline] = identity.actual.split('/');
    expect(cluster).toBe(identity.cluster);
    expect(database).toMatch(/^[1-9]\d*$/);
    expect(database).not.toBe(identity.original.split('/')[1]);
    expect(timeline).toBe('branch');
    expect(identity.owner).toBe(createHash('sha256').update('ёж').digest('hex'));
  });
  it('preserves the single call place, lease pair and fence', async () => {
    await refuses('INSERT INTO image_ai_call_place (id) VALUES (2)');
    await refuses(`UPDATE image_ai_call_place SET "callId"='x'`);
    await sql('UPDATE image_ai_call_place SET fenced=true');
    await refuses('UPDATE image_ai_call_place SET fenced=false');
    await refuses('TRUNCATE image_ai_call_place');
  });
  it.each(['image_ai_call_place', 'image_ai_calls'])('refuses row cleanup of %s', async (table) => {
    await sql(open);
    await refuses(`DELETE FROM ${table}`);
    expect(await rows(`SELECT 1 AS present FROM ${table}`)).toEqual([{ present: 1 }]);
  });
  it.each([
    ['gap', `${call} VALUES ('one',2,${month},'other',10,'open')`],
    ['negative reserve', `${call} VALUES ('one',1,${month},'other',-1,'open')`],
    ['kind', `${call} VALUES ('one',1,${month},'bad',10,'open')`],
    ['missing owner', `${call} VALUES ('one',1,${month},'personal',10,'open')`],
    ['mid-month', `${call} VALUES ('one',1,'2026-01-02','other',10,'open')`],
    [
      'already finished',
      `INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state,"finishedAt") VALUES ('one',1,${month},'other',10,'open',now())`,
    ],
    [
      'already cancelled',
      `INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state,"recordedMicroUsd") VALUES ('one',1,${month},'other',10,'cancelled',0)`,
    ],
    [
      'already deleted',
      `INSERT INTO image_ai_calls ("callId",number,"monthStart",kind,"reservedMicroUsd",state,"ownerHash","accountDeleted") VALUES ('one',1,${month},'personal',10,'open','hash',true)`,
    ],
  ])('refuses a new call: %s', async (_, insert) => {
    await refuses(insert);
  });

  it.each([
    `"reservedMicroUsd"=9`,
    `state='bad',"recordedMicroUsd"=1`,
    `state='settled'`,
    `state='unknown',"recordedMicroUsd"=9`,
    `state='cancelled',"recordedMicroUsd"=1`,
    `"accountDeleted"=true`,
  ])('rejects a corrupt update: %s', async (change) => {
    await sql(open);
    await refuses(`UPDATE image_ai_calls SET ${change}`);
  });
  it('neither erases nor reopens a cancelled call', async () => {
    await sql(`${open}; UPDATE image_ai_calls SET state='cancelled',"recordedMicroUsd"=0`);
    await refuses(settle);
    await refuses('DELETE FROM image_ai_calls');
    await refuses('TRUNCATE image_ai_calls');
  });
  it('requires distinct numbers even when neither writer sees the other call', async () => {
    await other(open);
    await sql(`SET LOCAL lock_timeout='250ms'`);
    await refuses(`${call} VALUES ('two',1,${month},'other',10,'open')`, '55P03');
  });

  it.each([
    ['call', personal],
    ['attempt', attempt],
    ['different owners', `${personal}; ${attempt.replace("'a',repeat", "'b',repeat")}`],
  ])('refuses an unmatched pair: %s', async (_, insert) => {
    await sql(insert);
    await rejectCommit();
  });
  it.each([
    `"requestDigest"='bad'`,
    `"monthStart"='2026-01-02'`,
    `outcome='bad'`,
    `"userId"='b'`,
    `id='other'`,
  ])('protects the attempt: %s', async (change) => {
    await sql(pair);
    await refuses(`UPDATE personal_emoji_attempts SET ${change}`);
  });
  it('rejects removal of a live account attempt at commit', async () => {
    await sql(`${pair}; COMMIT; BEGIN`);
    await sql('DELETE FROM personal_emoji_attempts');
    await rejectCommit();
    expect(await rows('SELECT id FROM personal_emoji_attempts')).toEqual([{ id: 'one' }]);
  });
  it('retains the attempt until account deletion and never removes its mark', async () => {
    await sql(`${pair}; COMMIT; BEGIN`);
    await refuses(`UPDATE image_ai_calls SET "accountDeleted"=true`);
    await refuses('TRUNCATE personal_emoji_attempts');
    await sql(`DELETE FROM users WHERE id='a'; COMMIT; BEGIN`);
    expect(await rows('SELECT id FROM personal_emoji_attempts')).toEqual([]);
    expect(await rows('SELECT "accountDeleted" FROM image_ai_calls')).toEqual([
      { accountDeleted: true },
    ]);
    await refuses(`UPDATE image_ai_calls SET "accountDeleted"=false`);
  });

  it('rejects uncovered spending at commit when the month is missing', async () => {
    await sql(`${open}; ${settle}`);
    await rejectCommit();
    expect(await rows('SELECT number FROM image_ai_calls')).toEqual([]);
  });
  it('allows late funding but rejects the combined cost at commit', async () => {
    await sql(`${open}; ${settle}; ${budget}; COMMIT; BEGIN`);
    await refuses(`UPDATE image_ai_calls SET "recordedMicroUsd"=5`);
    await sql(`${call} VALUES ('two',2,${month},'other',10,'open')`);
    await sql(`${settle} WHERE "callId"='two'`);
    await rejectCommit();
  });
  it.each([
    `UPDATE ai_monthly_budgets SET "spentMicroUsd"=5`,
    `UPDATE ai_monthly_budgets SET "monthStart"='2026-02-01'`,
    'DELETE FROM ai_monthly_budgets',
    'TRUNCATE ai_monthly_budgets',
  ])('keeps recorded calls funded: %s', async (change) => {
    await sql(`${budget}; ${open}; ${settle}; COMMIT; BEGIN`);
    await refuses(change);
  });
  it('locks the month while checking coverage', async () => {
    await sql(`${budget}; ${open}; COMMIT; BEGIN; SET LOCAL lock_timeout='250ms'`);
    await other('SELECT FROM ai_monthly_budgets FOR UPDATE');
    await sql(settle);
    await expect(sql('COMMIT')).rejects.toMatchObject({ code: '55P03' });
  });
  it('requires a fresh snapshot for both reservations and coverage', async () => {
    await sql(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; ${enable}`);
    await refuses(reserve);
    await sql(`${budget}; ${open}; ${settle}`);
    await rejectCommit();
  });
  it('requires nonnegative amounts', async () => {
    await sql(budget);
    for (const column of ['reservedMicroUsd', 'spentMicroUsd'])
      await refuses(`UPDATE ai_monthly_budgets SET "${column}"=-1`);
  });
  it('rejects missing or foreign authorization and requires a writer after fencing', async () => {
    await sql(close);
    await refuses(reserve);
    await sql(`UPDATE image_ai_call_place SET "openedFor"='elsewhere'`);
    await refuses(reserve);
    await sql(`${enable}; UPDATE image_ai_call_place SET fenced=true`);
    await refuses(reserve);
    await sql(`SET LOCAL clickmoji.ai_writer='writer'; ${reserve}`);
  });
  it('judges the actual rise of an upsert and charges a transfer as a new reservation', async () => {
    await sql(`${enable}; ${reserve}; ${close}`);
    await sql(`${reserve} ON CONFLICT ("monthStart") DO UPDATE SET "reservedMicroUsd"=1`);
    await refuses(`UPDATE ai_monthly_budgets SET "reservedMicroUsd"=2`);
    await refuses(`UPDATE ai_monthly_budgets SET "monthStart"='2026-02-01'`);
  });

  it.each(['reserve', 'delete account'])(
    'allows a site without ledger privileges to %s',
    async (action) => {
      const role = `ledger_site_${randomUUID().slice(0, 8)}`;
      await sql(`${enable}; ${pair}; COMMIT; BEGIN`);
      // A failed COMMIT rolls back role creation too. Keep the role active through deferred checks.
      await sql(`CREATE ROLE ${role} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT, DELETE ON users TO ${role}; GRANT INSERT ON ai_monthly_budgets TO ${role};
      SET LOCAL ROLE ${role}`);
      await refuses('SELECT FROM image_ai_call_place', '42501');
      await refuses('SELECT FROM image_ai_calls', '42501');
      await sql(action === 'reserve' ? reserve : `DELETE FROM users WHERE id='a'`);
      await sql('COMMIT');
      try {
        if (action === 'reserve') {
          expect(
            await rows(`SELECT "reservedMicroUsd"::int AS amount FROM ai_monthly_budgets`)
          ).toEqual([{ amount: 1 }]);
        } else {
          expect(await rows(`SELECT "accountDeleted" FROM image_ai_calls`)).toEqual([
            { accountDeleted: true },
          ]);
        }
      } finally {
        await sql(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      }
    }
  );

  it('rejects a gap while another writer has not committed the first number', async () => {
    await other(open);
    await refuses(`${call} VALUES ('two',2,${month},'other',10,'open')`);
  });

  it.each([
    ['attempt', personal, attempt],
    ['call', attempt, personal],
  ])('cannot rely on an uncommitted %s in another connection', async (_, insert, counterpart) => {
    await other(counterpart);
    await sql(insert);
    await rejectCommit();
  });

  it.each([
    [
      'fence',
      `UPDATE image_ai_call_place SET fenced=true`,
      `UPDATE image_ai_call_place SET fenced=false`,
    ],
    ['attempt', pair, 'TRUNCATE personal_emoji_attempts'],
    ['month', settle, `UPDATE ai_monthly_budgets SET "spentMicroUsd"=0`],
    ['months', settle, 'TRUNCATE ai_monthly_budgets'],
  ])('rechecks the committed %s after waiting for another writer', async (_, write, change) => {
    if (write === settle) {
      await sql(`${budget}; ${open}; COMMIT; BEGIN`);
      await other('SELECT FROM ai_monthly_budgets FOR UPDATE');
    }
    await other(write);
    const [{ pid }] = await rows('SELECT pg_backend_pid() AS pid');
    const result = Promise.allSettled([sql(change)]);
    try {
      await expect
        .poll(
          async () =>
            (await other(`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS waiting`))
              .rows[0].waiting,
          { timeout: 1500 }
        )
        .toBe(true);
      await other('COMMIT');
      expect(await result).toMatchObject([{ status: 'rejected', reason: { code: '23514' } }]);
    } finally {
      await other('ROLLBACK');
      await result;
    }
  });

  it('lets only one of two concurrent charges consume the remaining coverage', async () => {
    await sql(
      `${budget}; ${open}; ${call} VALUES ('two',2,${month},'other',10,'open'); COMMIT; BEGIN`
    );
    await sql(`${settle} WHERE "callId"='one'`);
    await other(`${settle} WHERE "callId"='two'`);
    const results = await Promise.allSettled([sql('COMMIT'), other('COMMIT')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: '23514' });
    expect(await rows(`SELECT sum("recordedMicroUsd")::int AS total FROM image_ai_calls`)).toEqual([
      { total: 6 },
    ]);
  });
});
