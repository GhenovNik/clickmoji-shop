// AGE-2098 (FR-22, AC-16): the commands of docs/ops.md for paid AI on a restored database are taken from the text and
// run as they are, with the shell functions of the same document, on a copy that the real pg_dump and pg_restore
// made. The owner of the target is not a superuser. The site has a role of its own, or it connects as this owner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { REPO_ROOT } from '../constants.mjs';
import { execute, SKIP, startPostgres } from './real-postgres.mjs';

const OPS = readFileSync(path.join(REPO_ROOT, 'docs', 'ops.md'), 'utf8');
function block(firstLine) {
  const start = `\`\`\`sh\n${firstLine}`;
  assert.equal(OPS.split(start).length, 2, `${firstLine} is there once`);
  return firstLine + OPS.split(start)[1].split('\n```')[0];
}
const COMMANDS = `${block("IMAGE='postgres:17-alpine@")}\n${block('# paid AI commands\n')}\n`;
// It stands in a list there, so it is indented.
const TRIAL = OPS.split(/^ +```sh\n(?= +# trial of the migration\n)/m)[1]
  .split(/^ +```$/m)[0]
  .replace(/^ +/gm, '');

// The write barrier of the target and the check of ownership, for the site that connects as the owner.
const BARRIER = [
  block('# Every user table and partitioned table in every user schema'),
  block("export RUNTIME_ROLE='<runtime-role>'").replace(/^.*\n/, ''),
].join('\n');
const CLOSE_TARGET = block("# Target: close the runtime role's write barrier");
const OWNERSHIP = block('# The same GRANTS_SQL and OWNERSHIP_SQL run on production');

const LINK = 'https://linear.app/example/issue/AGE-1#comment-1';
const REFUSED = /paid AI is not opened for this database/;
const STATE = `SELECT row_to_json(p) FROM image_ai_call_place p;
  SELECT json_agg(b ORDER BY "monthStart") FROM ai_monthly_budgets b;`;
const MONTH = `date_trunc('month', timezone('UTC', now()))`;
const RISE = (
  month
) => `INSERT INTO ai_monthly_budgets AS b ("monthStart", "reservedMicroUsd") VALUES (${month}, 5)
  ON CONFLICT ("monthStart") DO UPDATE SET "reservedMicroUsd" = b."reservedMicroUsd" + 5;`;

describe('paid AI on a restored database, by the text of docs/ops.md', { skip: SKIP }, () => {
  let server;
  let host;
  let copies = 0;

  // A URL as the text wants it: TLS, and the address that a container of pg_run reaches.
  const url = (database, user = 'target_owner') => {
    const address = new URL('postgresql://localhost:5432');
    address.hostname = host;
    address.username = user;
    address.password = server.password;
    address.pathname = `/${database}`;
    address.searchParams.set('sslmode', 'require');
    return address.href;
  };
  const shell = (command, { target, production = url('app', 'reader'), role = 'site' }) =>
    execute('/bin/bash', ['-c', `${COMMANDS}${command}`], {
      env: {
        PATH: process.env.PATH,
        HOME: os.homedir(),
        TARGET_URL: target.includes('://') ? target : url(target),
        PROD_READONLY_URL: production,
        ...(role === null ? {} : { RUNTIME_ROLE: role }),
      },
    });
  // A new target: another database, so another identity, also different from the one it is made of.
  const restored = async () => {
    const name = `restored_${(copies += 1)}`;
    await server.psql(`CREATE DATABASE ${name} OWNER target_owner`, 'postgres');
    const result = await execute('docker', [
      ...['exec', server.name, 'sh', '-c'],
      `pg_restore -U target_owner --no-owner --no-acl --exit-on-error -d ${name} /tmp/copy.dump`,
    ]);
    assert.equal(result.status, 0, result.stderr);
    return name;
  };
  const state = (database) => server.psql(STATE, database);
  const amounts = async (database) => (await state(database)).split('\n')[1];
  const place = async (database) => JSON.parse((await state(database)).split('\n')[0]);
  const identity = (database) => server.psql('SELECT ai_database_identity()', database);
  const open = (database) => server.psql('GRANT ALL ON ai_monthly_budgets TO site', database);
  const riseAsSite = (database, month = MONTH) =>
    server.attempt(`SET ROLE site; ${RISE(month)}`, database);
  const assertRefused = async (database) => {
    for (const month of [MONTH, `timestamp '2030-01-01'`]) {
      const result = await riseAsSite(database, month);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, REFUSED);
    }
  };
  const barrierClosed = async (database) =>
    assert.equal(
      await server.psql(
        `SELECT has_table_privilege('site', 'ai_monthly_budgets', 'INSERT, UPDATE, DELETE'),
                pg_has_role('target_owner', 'site', 'SET')`,
        database
      ),
      'f|f'
    );

  before(async () => {
    server = await startPostgres();
    const inspect = await execute('docker', [
      ...['inspect', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}', server.name],
    ]);
    host = inspect.stdout.trim();
    const tls = mkdtempSync(path.join(os.tmpdir(), 'clickmoji-tls-'));
    try {
      const made = spawnSync('openssl', [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=test'],
        ...['-keyout', path.join(tls, 'server.key'), '-out', path.join(tls, 'server.crt')],
      ]);
      assert.equal(made.status, 0, String(made.stderr));
      for (const name of readdirSync(tls)) {
        const put = await execute(
          'docker',
          ['exec', '-i', '-u', 'postgres', server.name, 'sh', '-c'].concat(
            `umask 077; cat > "$PGDATA/${name}"`
          ),
          { input: readFileSync(path.join(tls, name), 'utf8') }
        );
        assert.equal(put.status, 0, put.stderr);
      }
    } finally {
      rmSync(tls, { recursive: true });
    }
    await server.psql('ALTER SYSTEM SET ssl = on', 'postgres');
    await server.psql(
      `SELECT pg_reload_conf();
       CREATE ROLE target_owner LOGIN CREATEROLE PASSWORD '${server.password}';
       CREATE ROLE reader LOGIN PASSWORD '${server.password}';
       SET ROLE target_owner; CREATE ROLE site LOGIN;`,
      'postgres'
    );
    // The copy: pictures were open, and the month has money in it.
    await server.psql(
      `${RISE(MONTH)}
       UPDATE ai_monthly_budgets SET "spentMicroUsd" = 7000;
       UPDATE image_ai_call_place SET "acceptFrom" = '2026-01-01', fenced = false;`
    );
    const dump = await execute('docker', [
      ...['exec', server.name, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/copy.dump', 'app'],
    ]);
    assert.equal(dump.status, 0, dump.stderr);
  });
  after(() => server?.remove());

  it('a restored database refuses from its first moment, and the proof needs no open barrier', async () => {
    const target = await restored();
    const before = await state(target);
    await barrierClosed(target);
    const result = await shell('paid_ai_closed_on_target', { target });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      'paid AI: refused to site\npaid AI on the target: closed by its identity\n'
    );
    assert.equal(await state(target), before, 'nothing was changed');
    await barrierClosed(target);
    await open(target);
    await assertRefused(target);
    // The database that was copied goes on.
    assert.equal((await server.attempt(`BEGIN; ${RISE(MONTH)} ROLLBACK;`, 'app')).status, 0);
  });

  it('the trial of the migration shows the first database opened and a copy of it refused', async () => {
    const target = await restored();
    const { status, stdout, stderr } = await execute('/bin/bash', ['-c', `${COMMANDS}${TRIAL}`], {
      env: {
        PATH: process.env.PATH,
        HOME: os.homedir(),
        A_URL: url('app'),
        B_URL: url(target),
        RUNTIME_ROLE: 'site',
      },
    });
    assert.equal(status, 0, stderr);
    assert.equal(
      stdout,
      'trial: B has another identity\npaid AI: NOT opened for this database\npaid AI: refused to site\n'
    );
  });

  it('the place is read as a role that may only read, and an error is no answer', async () => {
    const read = (database) =>
      shell(`paid_ai_here '${url(database, 'reader')}'`, { target: database });
    const [target, closed] = [await restored(), await restored()];
    const denied = await read(target);
    assert.notEqual(denied.status, 0);
    assert.equal(denied.stdout, '');
    for (const database of ['app', target, closed]) {
      await server.psql('GRANT SELECT ON image_ai_call_place TO reader', database);
    }
    const said = async (database) => {
      const { status, stdout, stderr } = await read(database);
      assert.equal(status, 0, stderr);
      return stdout;
    };
    const not = 'paid AI: NOT opened for this database\n';
    assert.equal(await said('app'), 'paid AI: opened for this database\n');
    assert.equal(await said(target), not);
    assert.equal((await shell('paid_ai_stop "$TARGET_URL"', { target: closed })).status, 0);
    assert.equal(await said(closed), not);
    await server.psql(
      `ALTER TABLE image_ai_call_place DISABLE TRIGGER USER; DELETE FROM image_ai_call_place;`,
      closed
    );
    assert.equal(await said(closed), not);
  });

  it('when the refusal is not proven, paid AI is stopped behind the closed barrier and proven then', async () => {
    const byStop = async (target, options) => {
      const before = await amounts(target);
      const result = await shell('paid_ai_closed_on_target', { target, ...options });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(
        result.stdout.endsWith(
          'paid AI: stopped\npaid AI: refused to site\npaid AI on the target: closed by stop\n'
        ),
        result.stdout
      );
      assert.equal((await place(target)).openedFor, null);
      assert.equal(await amounts(target), before);
      await barrierClosed(target);
      await open(target);
      await assertRefused(target);
    };
    const allowed = async () => {
      const target = await restored();
      await server.psql(
        'UPDATE image_ai_call_place SET "openedFor" = ai_database_identity()',
        target
      );
      return target;
    };
    const [unread, same, live, other] = await Promise.all([
      ...[restored(), restored(), allowed(), allowed()],
    ]);
    await Promise.all([
      byStop(unread, { production: url('no_such_database', 'reader') }),
      byStop(same, { production: url(same, 'reader') }), // refused, but with the identity of Production
      byStop(live, { production: url(live, 'reader') }),
      byStop(other), // another identity, but paid AI is allowed there
    ]);
  });

  // What the proof must not rest on: which months the copy has.
  for (const [what, months] of [
    ['no month at all', 'DELETE FROM ai_monthly_budgets;'],
    [
      'only an old month',
      `ALTER TABLE ai_monthly_budgets DISABLE TRIGGER USER;
         UPDATE ai_monthly_budgets SET "monthStart" = '2026-01-01';
         ALTER TABLE ai_monthly_budgets ENABLE TRIGGER USER;`,
    ],
    ['the present month', ''],
    [
      'the first month that the proof would take as absent',
      `INSERT INTO ai_monthly_budgets ("monthStart") VALUES ('2999-01-01');`,
    ],
  ]) {
    it(`the refusal of a new row and of a change is proven with ${what}, and nothing is left`, async () => {
      const target = await restored();
      await server.psql(months, target);
      const before = await state(target);
      const result = await shell('paid_ai_closed_on_target', { target });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /closed by its identity\n$/);
      assert.equal(await state(target), before);
      await barrierClosed(target);
    });
  }

  // A database that refuses only one of the two is not proven closed, and the other one is named.
  for (const [only, open] of [
    ['INSERT', 'a change of a row'],
    ['UPDATE', 'a new row'],
  ]) {
    it(`a database that refuses only ${only} is not closed, not after stop either`, async () => {
      const target = await restored();
      await server.psql(
        `DROP TRIGGER guard_ai_monthly_budget ON ai_monthly_budgets;
           CREATE TRIGGER guard_ai_monthly_budget AFTER ${only} ON ai_monthly_budgets
           FOR EACH ROW EXECUTE FUNCTION guard_ai_monthly_budget();`,
        target
      );
      const before = await state(target);
      const proof = await shell('paid_ai_refused "$TARGET_URL"', { target });
      assert.notEqual(proof.status, 0);
      assert.equal(proof.stdout, '');
      assert.ok(proof.stderr.includes(`paid AI is NOT refused in this database: ${open}`));
      assert.equal(await state(target), before);

      const result = await shell('paid_ai_closed_on_target', { target });
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, 'paid AI: stopped\n');
      assert.equal(await amounts(target), before.split('\n')[1]);
      await barrierClosed(target);
    });
  }

  it('another error than the refusal of the place is no proof', async () => {
    const target = await restored();
    await server.psql(
      `CREATE FUNCTION other_refusal() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW."reservedMicroUsd" > 0 THEN RAISE EXCEPTION 'something else' USING ERRCODE = '23514'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER a_other BEFORE INSERT OR UPDATE ON ai_monthly_budgets
         FOR EACH ROW EXECUTE FUNCTION other_refusal();`,
      target
    );
    const before = await state(target);
    const proof = await shell('paid_ai_refused "$TARGET_URL"', { target });
    assert.notEqual(proof.status, 0);
    assert.equal(proof.stdout, '');
    assert.match(proof.stderr, /something else/);
    assert.equal(await state(target), before);
  });

  it('a database that refuses everybody but the role of the site is not closed', async () => {
    const target = await restored();
    await server.psql(
      `DROP TRIGGER guard_ai_monthly_budget ON ai_monthly_budgets;
         CREATE TRIGGER guard_ai_monthly_budget AFTER INSERT OR UPDATE ON ai_monthly_budgets
         FOR EACH ROW WHEN (current_user <> 'site') EXECUTE FUNCTION guard_ai_monthly_budget();`,
      target
    );
    const before = await state(target);
    const proof = await shell('paid_ai_refused "$TARGET_URL"', { target });
    assert.notEqual(proof.status, 0);
    assert.equal(proof.stdout, '');
    assert.match(proof.stderr, /paid AI is NOT refused in this database: a new row \(rows: 1\)/);
    assert.equal(await state(target), before);
  });

  it('nothing is said when the target cannot be read, or the role of the site is not known', async () => {
    const target = await restored();
    for (const options of [
      { target: url('no_such_database') },
      { target, role: 'no_such_role' },
      { target, role: '' },
    ]) {
      const result = await shell('paid_ai_closed_on_target', options);
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(result.stdout, /on the target|refused/);
    }
    for (const command of ['paid_ai_stop "$TARGET_URL"', `paid_ai_allow "$TARGET_URL" '${LINK}'`]) {
      const result = await shell(command, { target: url('no_such_database') });
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
    }
  });

  it('allow without the link, or with a wrong one, changes nothing', async () => {
    const target = await restored();
    const before = await state(target);
    const wrong = [
      ...[
        '',
        "''",
        'yes',
        "'http://linear.app/a'",
        'https://',
        'https://linear.app',
        'https://linear.app/',
      ],
      ...["'https://linear.app/a b'", `' ${LINK}'`, `$'${LINK}\\nyes'`, "'ftp://linear.app/a'"],
    ];
    await Promise.all(
      wrong.map(async (link) => {
        const result = await shell(`paid_ai_allow "$TARGET_URL" ${link}`, { target });
        assert.notEqual(result.status, 0, link);
        assert.equal(result.stdout, '', link);
        assert.match(result.stderr, /allow needs the https link/, link);
      })
    );
    assert.equal(await state(target), before);
  });

  it('allow opens this database once, pictures 15 minutes later; stop closes it again', async () => {
    const target = await restored();
    const money = await amounts(target);
    const allow = `paid_ai_allow "$TARGET_URL" '${LINK}'`;
    const first = await shell(allow, { target });
    assert.equal(first.status, 0, first.stderr);
    const at = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d';
    assert.match(
      first.stdout,
      new RegExp(`^paid AI: allowed at ${at}Z by ${LINK}; pictures: from ${at}Z\\n$`)
    );
    const row = await place(target);
    assert.equal(row.openedFor, await identity(target));
    assert.equal(
      await server.psql(
        `SELECT round(extract(epoch FROM "acceptFrom" - "updatedAt")),
                "updatedAt" BETWEEN timezone('UTC', now()) - interval '1 minute' AND timezone('UTC', now())
         FROM image_ai_call_place`,
        target
      ),
      '900|t'
    );
    assert.equal(await amounts(target), money, 'no amount changed');

    const opened = await state(target);
    const again = await shell(allow, { target });
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /allowed in this database already; nothing was changed/);
    assert.equal(await state(target), opened);
    // The proof of the refusal does not say yes here, and leaves nothing behind.
    const proof = await shell('paid_ai_refused "$TARGET_URL"', { target });
    assert.notEqual(proof.status, 0);
    assert.equal(proof.stdout, '');
    assert.match(proof.stderr, /paid AI is NOT refused/);
    assert.equal(await state(target), opened);
    await barrierClosed(target);

    await open(target);
    assert.equal((await riseAsSite(target)).status, 0, 'texts go on');
    const raised = await amounts(target);
    const stop = await shell('paid_ai_stop "$TARGET_URL"', { target });
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, 'paid AI: stopped\n');
    assert.equal(await amounts(target), raised);
    await assertRefused(target);
    // Lowering a reservation stays allowed: a call that runs is still recorded.
    assert.equal(
      (await server.attempt('UPDATE ai_monthly_budgets SET "reservedMicroUsd" = 0', target)).status,
      0
    );
  });

  it('allow leaves pictures closed when the copy had them closed, and needs the row of the place', async () => {
    const target = await restored();
    await server.psql('UPDATE image_ai_call_place SET "acceptFrom" = NULL', target);
    const allow = `paid_ai_allow "$TARGET_URL" '${LINK}'`;
    const result = await shell(allow, { target });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /; pictures: closed\n$/);
    assert.equal((await place(target)).acceptFrom, null);

    await server.psql(
      `SET session_replication_role = replica; DELETE FROM image_ai_call_place;`,
      target
    );
    const missing = await shell(allow, { target });
    assert.notEqual(missing.status, 0);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /the row of the place is missing/);
  });

  // A reservation that has begun and is not committed yet, held for some seconds. Resolves with its exit code.
  const holding = (database, seconds) =>
    execute('docker', [
      ...['exec', server.name, 'psql', '-X', '-q', '-A', '-t', '-U', 'postgres', '-d', database],
      ...['-v', 'ON_ERROR_STOP=1', '-c', 'BEGIN', '-c'],
      'UPDATE ai_monthly_budgets SET "reservedMicroUsd" = "reservedMicroUsd" - 1',
      ...['-c', `SELECT pg_sleep(${seconds})`, '-c', 'COMMIT'],
    ]).then(({ status }) => status);
  for (const [name, command, line] of [
    ['stop', 'paid_ai_stop "$TARGET_URL"', /^paid AI: stopped\n$/],
    ['allow', `paid_ai_allow "$TARGET_URL" '${LINK}'`, /^paid AI: allowed /],
  ]) {
    it(`${name} waits for a writer that has begun, and changes nothing after ten seconds`, async () => {
      const [short, long] = await Promise.all([restored(), restored()]);
      const waits = async () => {
        const writer = holding(short, 4);
        // The writer holds the row before the command starts.
        await waitForWriter(short);
        const result = await shell(command, { target: short });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, line);
        assert.equal(await server.psql(WRITERS, short), '0', 'the writer has ended before');
        assert.equal(await writer, 0);
        assert.match(await amounts(short), /"reservedMicroUsd":4,/);
      };
      const givesUp = async () => {
        const before = await state(long);
        const writer = holding(long, 25);
        await waitForWriter(long);
        const result = await shell(command, { target: long });
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /lock timeout/);
        assert.equal(await server.psql(WRITERS, long), '1', 'the writer still runs');
        assert.equal(await state(long), before);
        assert.equal(await writer, 0);
      };
      await Promise.all([waits(), givesUp()]);
    });
  }
  const WRITERS = `SELECT count(*) FROM pg_stat_activity
    WHERE datname = current_database() AND query LIKE '%pg_sleep%' AND pid <> pg_backend_pid()`;
  const waitForWriter = async (database) => {
    for (let left = 100; left > 0; left -= 1) {
      if ((await server.psql(WRITERS, database)) === '1') return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('no writer');
  };

  it('a copy from before the migration is closed by the migration and stop', async () => {
    const target = `restored_${(copies += 1)}`;
    await server.psql(`CREATE DATABASE ${target}`, 'postgres');
    const folder = path.join(REPO_ROOT, 'prisma', 'migrations');
    const migrations = readdirSync(folder)
      .filter((name) => /^\d{14}_/.test(name))
      .sort()
      .map((name) => [name, readFileSync(path.join(folder, name, 'migration.sql'), 'utf8')]);
    const index = migrations.findIndex(([name]) => name.endsWith('_add_picture_budget'));
    await server.psql(
      migrations
        .slice(0, index)
        .map(([, sql]) => sql)
        .join('\n;\n'),
      target
    );
    await server.psql(`${RISE(MONTH)} GRANT ALL ON ALL TABLES IN SCHEMA public TO site;`, target);
    assert.equal((await riseAsSite(target)).status, 0, 'such a copy has no lock');
    const owner = url(target, 'postgres');
    const early = await shell('paid_ai_closed_on_target', { target: owner });
    assert.notEqual(early.status, 0);
    assert.doesNotMatch(early.stdout, /on the target/);

    const money = await server.psql('SELECT json_agg(b) FROM ai_monthly_budgets b', target);
    await server.psql(migrations[index][1], target);
    assert.equal((await riseAsSite(target)).status, 0, 'the migration opens it');
    await server.psql('UPDATE ai_monthly_budgets SET "reservedMicroUsd" = 10', target);
    const result = await shell('paid_ai_stop "$TARGET_URL" && paid_ai_closed_on_target', {
      target: owner,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^paid AI: stopped\n[^]*paid AI on the target: closed /);
    await assertRefused(target);
    assert.equal(await server.psql('SELECT json_agg(b) FROM ai_monthly_budgets b', target), money);
  });

  describe('the site connects as the owner of the tables, which runs the check too', () => {
    const role = 'target_owner';
    // Every right on a relation, every role and every membership, and the rows of the account.
    const RIGHTS = `
      SELECT json_agg(json_build_array(relname, relowner::regrole, relacl) ORDER BY relname)
        FROM pg_class WHERE relnamespace = 'public'::regnamespace;
      SELECT json_agg(r ORDER BY oid) FROM pg_roles r;
      SELECT json_agg(m ORDER BY oid) FROM pg_auth_members m;`;
    const everything = async (database) => [
      await state(database),
      await server.psql(RIGHTS, database),
    ];
    const refusedTo = 'paid AI: refused to target_owner\n';
    // A right that somebody else has makes the rights of the owner explicit, so the barrier can take them away.
    const barred = async () => {
      const target = await restored();
      await server.psql('GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader', target);
      const folder = mkdtempSync(path.join(os.tmpdir(), 'clickmoji-barrier-'));
      try {
        const closed = await shell(`${BARRIER}\nDIFF_DIR='${folder}'\n${CLOSE_TARGET}`, {
          target,
          role,
        });
        assert.equal(closed.stdout, 'barrier target: closed\n', closed.stderr);
      } finally {
        rmSync(folder, { recursive: true });
      }
      const denied = await server.attempt(`SET ROLE target_owner; ${RISE(MONTH)}`, target);
      assert.match(denied.stderr, /permission denied for table ai_monthly_budgets/);
      return target;
    };

    it('this owner is no superuser and may not grant itself', async () => {
      const target = await restored();
      assert.equal(
        await server.psql(
          `SELECT rolsuper, pg_has_role(oid, oid, 'MEMBER WITH ADMIN OPTION'),
                  (SELECT relowner = r.oid FROM pg_class WHERE oid = 'ai_monthly_budgets'::regclass)
           FROM pg_roles r WHERE rolname = 'target_owner'`,
          target
        ),
        'f|f|t'
      );
    });

    it('a closed database is proven closed, and nothing is left', async () => {
      const target = await restored();
      const before = await everything(target);
      const proof = await shell('paid_ai_refused "$TARGET_URL"', { target, role });
      assert.equal(proof.status, 0, proof.stderr);
      assert.equal(proof.stdout, refusedTo);
      const result = await shell('paid_ai_closed_on_target', { target, role });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${refusedTo}paid AI on the target: closed by its identity\n`);
      assert.deepEqual(await everything(target), before);
    });

    it('the trial of the migration passes', async () => {
      const { status, stdout, stderr } = await execute('/bin/bash', ['-c', `${COMMANDS}${TRIAL}`], {
        env: {
          PATH: process.env.PATH,
          HOME: os.homedir(),
          A_URL: url('app'),
          B_URL: url(await restored()),
          RUNTIME_ROLE: role,
        },
      });
      assert.equal(status, 0, stderr);
      assert.equal(
        stdout,
        `trial: B has another identity\npaid AI: NOT opened for this database\n${refusedTo}`
      );
    });

    // Each of the ways to write is looked at, as for a separate role.
    for (const [what, change, way] of [
      ['open', 'UPDATE image_ai_call_place SET "openedFor" = ai_database_identity();', 'a new row'],
      ...[
        ['INSERT', 'a change of a row'],
        ['UPDATE', 'a new row'],
      ].map(([only, other]) => [
        `closed only for ${only}`,
        `DROP TRIGGER guard_ai_monthly_budget ON ai_monthly_budgets;
         CREATE TRIGGER guard_ai_monthly_budget AFTER ${only} ON ai_monthly_budgets
         FOR EACH ROW EXECUTE FUNCTION guard_ai_monthly_budget();`,
        other,
      ]),
    ]) {
      it(`a database that is ${what} is NOT refused, and nothing is left`, async () => {
        const target = await restored();
        await server.psql(change, target);
        const before = await everything(target);
        const proof = await shell('paid_ai_refused "$TARGET_URL"', { target, role });
        assert.notEqual(proof.status, 0);
        assert.equal(proof.stdout, '');
        assert.ok(
          proof.stderr.includes(`paid AI is NOT refused in this database: ${way} (rows: 1)`),
          proof.stderr
        );
        assert.deepEqual(await everything(target), before);
      });
    }

    it('behind the closed barrier the refusal is proven, with and without the present month', async () => {
      const target = await barred();
      for (const months of ['', 'DELETE FROM ai_monthly_budgets;']) {
        await server.psql(`SET session_replication_role = replica; ${months}`, target);
        const before = await everything(target);
        const result = await shell('paid_ai_closed_on_target', { target, role });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `${refusedTo}paid AI on the target: closed by its identity\n`);
        assert.deepEqual(await everything(target), before);
      }
    });

    it('behind the closed barrier an open database is stopped, and the barrier stays closed', async () => {
      const target = await barred();
      await server.psql(
        'UPDATE image_ai_call_place SET "openedFor" = ai_database_identity()',
        target
      );
      const [, rights] = await everything(target);
      const money = await amounts(target);
      const proof = await shell('paid_ai_refused "$TARGET_URL"', { target, role });
      assert.notEqual(proof.status, 0);
      assert.match(proof.stderr, /paid AI is NOT refused in this database: a new row \(rows: 1\)/);
      const result = await shell('paid_ai_closed_on_target', { target, role });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        `paid AI: stopped\n${refusedTo}paid AI on the target: closed by stop\n`
      );
      assert.equal((await place(target)).openedFor, null);
      assert.equal(await amounts(target), money);
      assert.equal(await server.psql(RIGHTS, target), rights);
      // Nothing opens it from behind the barrier.
      const closed = await everything(target);
      const allow = await shell(`paid_ai_allow "$TARGET_URL" '${LINK}'`, { target, role });
      assert.notEqual(allow.status, 0);
      assert.equal(allow.stdout, '');
      assert.deepEqual(await everything(target), closed);
    });

    it('allow and stop work before an open barrier', async () => {
      const target = await restored();
      const allow = await shell(`paid_ai_allow "$TARGET_URL" '${LINK}'`, { target, role });
      assert.equal(allow.status, 0, allow.stderr);
      assert.match(allow.stdout, /^paid AI: allowed at /);
      const [, rights] = await everything(target);
      const stop = await shell('paid_ai_stop "$TARGET_URL"', { target, role });
      assert.equal(stop.status, 0, stop.stderr);
      assert.equal(stop.stdout, 'paid AI: stopped\n');
      assert.equal(await server.psql(RIGHTS, target), rights);
    });

    it('an empty, a missing or an unknown role is an error, never this owner', async () => {
      const target = await restored();
      const before = await everything(target);
      for (const [other, error] of [
        ['', /zero-length delimited identifier/],
        [null, /zero-length delimited identifier/],
        ['no_such_role', /role "no_such_role" does not exist/],
        ['TARGET_OWNER', /role "TARGET_OWNER" does not exist/],
        [' target_owner', /role " target_owner" does not exist/],
      ]) {
        const proof = await shell('paid_ai_refused "$TARGET_URL"', { target, role: other });
        assert.notEqual(proof.status, 0);
        assert.equal(proof.stdout, '');
        assert.match(proof.stderr, error);
      }
      assert.deepEqual(await everything(target), before);
    });

    it('the check of ownership stops the recovery, as its text says', async () => {
      const target = await restored();
      const folder = mkdtempSync(path.join(os.tmpdir(), 'clickmoji-barrier-'));
      try {
        const result = await shell(`${BARRIER}\nDIFF_DIR='${folder}'\n${OWNERSHIP}`, {
          target,
          role,
        });
        assert.notEqual(result.status, 0);
        assert.doesNotMatch(result.stdout, /ownership: none/);
      } finally {
        rmSync(folder, { recursive: true });
      }
    });
  });
});
