// The image of PostgreSQL gives every container an anonymous volume. None of them may outlive its container:
// not after a normal run of the backup, a stopped one, one that ran out of time, a killed one, and not after a
// test that failed. Real Docker; runs only with CLICKMOJI_BACKUP_INTEGRATION=1.
//
// Other work on the same machine makes and removes volumes too, so a bare number proves nothing. A stand-in for
// `docker` in front of the real one writes down the volumes of each container right after it was made, while it is
// there. Exactly those must be gone. The numbers are printed beside.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { EXIT, LEDGER_NAME, MESSAGES, POSTGRES_BASE_IMAGE } from '../constants.mjs';
import { ownerArgs, ownerNumber } from '../ownership.mjs';
import { removeOwned } from './containers.mjs';
import { listCopies, makeSandbox, readStatus } from './helpers.mjs';
import { execute, SKIP, startPostgres } from './real-postgres.mjs';

const TIMEOUT_MS = 15_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`not in time: ${what}`);
}
const docker = async (...args) => {
  const result = await execute('docker', args);
  assert.equal(result.status, 0, `docker ${args[0]}: ${result.stderr}`);
  return result.stdout.split('\n').filter(Boolean);
};
// The command starts a second process, which does the work. Both are in the group.
const killGroup = (child) => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
};
const volumes = () => docker('volume', 'ls', '-q');

describe('no anonymous volume outlives its container', { skip: SKIP, timeout: 900_000 }, () => {
  let sandbox;
  let bin;
  let earlier;
  const groups = []; // the runs of the backup, each a process group of its own
  const file = (name) => path.join(sandbox.root, name);
  // [{ id, name, number, volumes }] of every container made through the stand-in, the number as it was sent.
  const made = () =>
    !existsSync(file('made'))
      ? []
      : readFileSync(file('made'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => line.trim().split(' '))
          .map(([number, id, name, ...own]) => ({ id, name: name.slice(1), number, volumes: own }));
  const madeStep = (step) =>
    made().find(({ name }) => name.startsWith(`clickmoji-backup-${step}-`));

  beforeEach(async () => {
    sandbox = makeSandbox();
    bin = file('docker');
    // `late-<step>` makes the answer to a create come too late: the container is there, its client hangs.
    writeFileSync(
      bin,
      `#!/bin/sh
case "$1" in create|run) ;; port) [ ! -e '${file('no-port')}' ] || exit 1; exec docker "$@" ;; *) exec docker "$@" ;; esac
id=$(docker "$@") || exit $?
for arg; do case "$arg" in clickmoji.owner=*) number=\${arg#*=} ;; esac; done
docker inspect -f "$number "'{{.Id}} {{.Name}}{{range .Mounts}}{{if eq .Type "volume"}} {{.Name}}{{end}}{{end}}' "$id" >> '${file('made')}'
case "$*" in *clickmoji-backup-dump-*) [ ! -e '${file('late')}' ] || exec sleep 120 ;; esac
echo "$id"
`,
      { mode: 0o755 }
    );
    earlier = await volumes();
  });
  // Whatever a case did: its runs and its containers, known by their ids, are gone.
  afterEach(async () => {
    for (const child of groups.splice(0)) killGroup(child);
    const there = new Set(await docker('ps', '-aq', '--no-trunc'));
    const errors = [];
    for (const container of made().filter(({ id }) => there.has(id))) {
      try {
        removeOwned(container);
      } catch (error) {
        errors.push(error.message);
      }
    }
    sandbox.cleanup();
    assert.deepEqual(errors, []);
  });

  // The volumes that were seen are gone. The daemon removes a container with --rm on its own, a moment later.
  async function nothingLeft(t, containers) {
    const own = made();
    assert.equal(own.length, containers, 'every container was seen');
    for (const { name, volumes: its } of own) assert.equal(its.length, 1, `the volume of ${name}`);
    const left = async () => {
      const now = new Set(await volumes());
      return own.flatMap(({ name, volumes: [volume] }) =>
        now.has(volume) ? [{ name, volume }] : []
      );
    };
    for (let tries = 0; tries < 20 && (await left()).length > 0; tries += 1) await sleep(250);
    const rest = await left();
    t.diagnostic(
      `volumes before ${earlier.length}, after ${(await volumes()).length}, own ${own.length}`
    );
    assert.deepEqual(rest, []);
  }

  describe('of the backup', () => {
    let server;
    before(async () => {
      server = await startPostgres();
    });
    after(() => server?.remove());

    const start = (env = {}) => {
      const child = spawn(process.execPath, [sandbox.cli], {
        env: {
          PATH: process.env.PATH,
          TMPDIR: sandbox.tmp,
          DATABASE_URL: server.urlOf(),
          BACKUP_DIR: sandbox.backupDir,
          BACKUP_STATUS_FILE: sandbox.statusFile,
          BACKUP_DOCKER_BIN: bin,
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      groups.push(child);
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (part) => (output += part));
      const done = new Promise((resolve) =>
        child.on('close', (code, signal) => resolve({ status: code ?? signal, output }))
      );
      return { child, done };
    };
    // While `work` runs, a transaction holds a table, so the container of the dump runs and waits.
    async function whileHeld(work) {
      const held = server.attempt(
        `BEGIN; LOCK TABLE users IN ACCESS EXCLUSIVE MODE; SELECT 'holds', pg_sleep(600);`
      );
      const release = async () => {
        await server.psql(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(600)%' AND pid <> pg_backend_pid();`
        );
        await held;
      };
      const waits = () =>
        until(
          async () =>
            (await server.psql(
              `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock';`
            )) !== '0',
          'the dump waits for the table'
        );
      try {
        await until(
          async () =>
            (await server.psql(
              `SELECT count(*) FROM pg_locks WHERE relation = 'users'::regclass AND mode = 'AccessExclusiveLock' AND granted;`
            )) === '1',
          'the table is held'
        );
        await work({ waits, release });
      } finally {
        await release();
      }
    }

    it('after a normal run', async (t) => {
      const { status, output } = await start().done;
      assert.equal(status, EXIT.ok, output);
      assert.equal(listCopies(sandbox.backupDir).length, 1);
      await nothingLeft(t, 2);
    });

    it('after a run that a signal stopped while its container was running', async (t) => {
      await whileHeld(async ({ waits }) => {
        const { child, done } = start();
        await waits();
        child.kill('SIGTERM');
        assert.equal((await done).status, EXIT.interrupted);
      });
      await nothingLeft(t, 1);
    });

    it('after a run whose container was made too late to be answered', async (t) => {
      writeFileSync(file('late'), '');
      const { status } = await start({ BACKUP_DOCKER_TIMEOUT_MS: String(TIMEOUT_MS) }).done;
      assert.equal(status, EXIT.failed);
      assert.equal(existsSync(path.join(sandbox.backupDir, LEDGER_NAME)), false, 'proven gone');
      await nothingLeft(t, 1);
    });

    it('after a killed run, when the next one has removed its container by the ledger', async (t) => {
      await whileHeld(async ({ waits, release }) => {
        const killed = start();
        await waits();
        killGroup(killed.child);
        assert.equal((await killed.done).status, 'SIGKILL');
        const { name } = madeStep('dump');
        const next = start();
        await until(
          async () => (await docker('ps', '-aq', '--filter', `name=^${name}$`)).length === 0,
          'the next run removes the container'
        );
        await release();
        const { status, output } = await next.done;
        assert.equal(status, EXIT.ok, output);
      });
      await nothingLeft(t, 3);
    });

    // Somebody else's container, with the name that the ledger of an earlier run holds. It has the label of
    // another number, so this test can prove it its own and remove it at the end.
    it('and the volume of a container that is not proven ours stays, whatever its name is', async (t) => {
      const name = `clickmoji-backup-dump-${ownerNumber().slice(0, 12)}`;
      const number = ownerNumber();
      const run = ['run', '-d', '--rm', '--name', name, ...ownerArgs(number)];
      const image = [POSTGRES_BASE_IMAGE, 'sleep', '600'];
      const result = await execute(bin, [...run, '--entrypoint', '', ...image]);
      assert.equal(result.status, 0, result.stderr);
      const [foreign] = made();
      const [volume] = foreign.volumes;
      assert.ok(volume);
      const there = async () => {
        assert.deepEqual(await docker('ps', '-q', '--no-trunc', '--filter', `name=^${name}$`), [
          foreign.id,
        ]);
        assert.ok((await volumes()).includes(volume), 'its volume is there');
      };
      mkdirSync(sandbox.backupDir, { recursive: true, mode: 0o700 });
      for (const [numbers, why] of [
        [{ [name]: ownerNumber() }, 'не доказано, что он наш'],
        [{}, 'старая запись без номера'],
      ]) {
        const ledger = { containers: [name], states: { [name]: 'exists' }, numbers };
        writeFileSync(path.join(sandbox.backupDir, LEDGER_NAME), JSON.stringify(ledger));
        const { status, output } = await start().done;
        assert.equal(status, EXIT.failed);
        for (const text of [output, readStatus(sandbox)])
          assert.ok(text.includes(`${MESSAGES.containers}: ${name} (${why})`), text);
        const kept = JSON.parse(readFileSync(path.join(sandbox.backupDir, LEDGER_NAME), 'utf8'));
        assert.deepEqual(kept.containers, [name]);
        await there();
      }
      assert.equal(made().length, 1, 'no run started a container');
      removeOwned(foreign);
      await nothingLeft(t, 1);
      // With the name free, the entry is proven gone and the next run makes its copy.
      const { status, output } = await start().done;
      assert.equal(status, EXIT.ok, output);
      await nothingLeft(t, 3);
    });
  });

  describe('of the server of a test', () => {
    it('after a test that failed', async (t) => {
      const failing = file('failing.test.mjs');
      writeFileSync(
        failing,
        `import { after, it } from 'node:test';
import { startPostgres } from ${JSON.stringify(new URL('./real-postgres.mjs', import.meta.url).href)};
let server;
after(() => server?.remove());
it('fails with a running server', async () => {
  server = await startPostgres({ bin: ${JSON.stringify(bin)} });
  throw new Error('the test failed');
});
`
      );
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT; // it would make the inner runner a part of this one
      const result = await execute(process.execPath, ['--test', '--test-reporter=tap', failing], {
        env,
      });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /the test failed/);
      await nothingLeft(t, 1);
    });

    it('after a server that failed on its start', async (t) => {
      writeFileSync(file('no-port'), '');
      await assert.rejects(startPostgres({ bin }), /docker port/);
      await nothingLeft(t, 1);
    });
  });
});
