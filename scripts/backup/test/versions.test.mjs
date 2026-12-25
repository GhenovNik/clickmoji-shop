// AC-6 of AGE-2097: the real earlier versions of scripts/backup, taken from git, against a directory
// where the check of families has run. Only temporary directories and the fake docker are used.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EXIT, FAMILY_STATE_NAME, LOCK_NAME, MESSAGES } from '../constants.mjs';
import { RETENTION_TABLES } from '../retention-tables.mjs';
import {
  BACKUP_SRC,
  BARRIER,
  envFor,
  listCopies,
  makeSandbox,
  readDockerLog,
  runCli,
  SECOND_BARRIER,
  syntheticDatabase,
} from './helpers.mjs';

// The merge commits, and where each version takes its lock. The first one refuses a directory for the
// copies inside its own repository, so it stands in a project beside it; the others demand the
// `backups` of their own project.
const VERSIONS = [
  ['#156, the first one', 'd4a23da', BARRIER, { apart: true }],
  ['#265, the check of photo references', '5034a92', SECOND_BARRIER],
  ['the last master before the check of families', 'b0c1ff2', SECOND_BARRIER],
];

const git = (args, options = {}) =>
  spawnSync('git', ['-C', BACKUP_SRC, ...args], { maxBuffer: 64 * 1024 * 1024, ...options });

let sandbox;
let env;
const db = syntheticDatabase();
beforeEach(() => {
  sandbox = makeSandbox();
  // The tables that the lists of the earlier versions ask for.
  const tables = RETENTION_TABLES.map(({ table }) => table);
  env = envFor(sandbox, db, {
    BACKUP_ENCRYPT: '0',
    FAKE_IDENTITIES: tables.map((table) => `${table}\tid text NO`).join('\n'),
    FAKE_COUNTS: JSON.stringify(Object.fromEntries(tables.map((table) => [table, 1]))),
  });
});
afterEach(() => sandbox.cleanup());

// Puts the files of that commit, unchanged, in the place of scripts/backup in the project of the
// sandbox, as an update of the checkout does. A process that is working has read its files already.
// Returns what runs them.
function checkout(commit, { apart = false } = {}) {
  const root = git(['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout.trim();
  const archive = git(['-C', root, 'archive', commit, 'scripts/backup']);
  assert.equal(
    archive.status,
    0,
    `commit ${commit} is needed; in a shallow clone run: git fetch --unshallow`
  );
  const repo = apart ? path.join(sandbox.root, 'apart') : sandbox.repo;
  const dir = path.join(repo, 'scripts', 'backup');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync('tar', ['-x', '-C', repo], { input: archive.stdout }).status, 0);
  return path.join(dir, 'cli.mjs');
}
function checkoutCurrent() {
  rmSync(path.dirname(sandbox.cli), { recursive: true });
  cpSync(BACKUP_SRC, path.dirname(sandbox.cli), {
    recursive: true,
    filter: (file) => path.basename(file) !== 'test',
  });
}

const files = () =>
  readdirSync(sandbox.backupDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== LOCK_NAME)
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, 'utf8')]);
const run = (args = [], extra = {}, cli = sandbox.cli) =>
  runCli({ ...env, ...extra }, args, { cli });
const BUSY = `backup: ${MESSAGES.busy}\n`; // what an earlier version says of the barrier
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100)); // names have seconds

// True once docker was asked to start the container of the dump, the last call before its end.
const dumping = () =>
  readDockerLog(sandbox).some(({ argv }) => argv[0] === 'start' && argv.at(-1).includes('-dump-'));

async function waitFor(check, timeoutMs = 20_000) {
  const started = Date.now();
  while (!check()) {
    assert.ok(Date.now() - started < timeoutMs, 'the condition was reached in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

for (const [what, commit, lockOf, where] of VERSIONS) {
  describe(`${what} (${commit})`, () => {
    it('works in a directory of its own: the test really runs it', async () => {
      const result = await run([], {}, checkout(commit, where));
      assert.equal(result.code, EXIT.ok, result.stdout + result.stderr);
      assert.equal(listCopies(sandbox.backupDir).length, 1);
    });

    for (const left of ['the marked copies', 'no copy', 'no copy and no state file']) {
      it(`stops before the dump and removes nothing after the new code has run, with ${left}`, async () => {
        assert.equal((await run()).code, EXIT.ok);
        if (left !== 'the marked copies') {
          for (const name of listCopies(sandbox.backupDir)) {
            rmSync(path.join(sandbox.backupDir, name));
            rmSync(path.join(sandbox.backupDir, 'meta', `${name}.json`));
          }
        }
        if (left === 'no copy and no state file') {
          rmSync(path.join(sandbox.backupDir, 'meta', FAMILY_STATE_NAME));
        }
        const before = files();
        const cli = checkout(commit, where);
        rmSync(sandbox.logFile, { force: true });
        for (const args of [[], ['--allow-row-drop']]) {
          const result = await run(args, { BACKUP_RETENTION_COUNT: '1' }, cli);
          assert.deepEqual([result.code, result.stdout], [EXIT.busy, BUSY]);
        }
        assert.deepEqual(readDockerLog(sandbox), [], 'docker was not called');
        assert.deepEqual(files(), before);
      });
    }

    it('while it is working the new code reports busy and changes nothing; then it takes over', async () => {
      const cli = checkout(commit, where);
      assert.equal((await run([], {}, cli)).code, EXIT.ok);
      const [good] = listCopies(sandbox.backupDir);
      const bytes = readFileSync(path.join(sandbox.backupDir, good), 'utf8');

      rmSync(sandbox.logFile);
      // Held in its dump by a container that does not end.
      const working = spawn(process.execPath, [cli], {
        env: { ...env, FAKE_DOCKER_MODE: 'interrupt' },
        stdio: 'ignore',
      });
      const exited = new Promise((resolve) => working.on('close', resolve));
      try {
        await waitFor(dumping);
        const calls = readDockerLog(sandbox).length;
        checkoutCurrent();
        const refused = await run();
        assert.equal(refused.code, EXIT.busy);
        assert.equal(refused.stdout, BUSY);
        assert.equal(readDockerLog(sandbox).length, calls);
        const held = lockOf(sandbox.backupDir);
        assert.equal(
          readdirSync(path.dirname(held), { withFileTypes: true })
            .find((entry) => entry.name === path.basename(held))
            .isFile(),
          true,
          'its lock file stands'
        );
      } finally {
        working.kill('SIGTERM');
        await exited;
      }
      await nextSecond();
      const result = await run();
      assert.equal(result.code, EXIT.ok, result.stdout);
      assert.equal(listCopies(sandbox.backupDir).length, 2);
      assert.equal(readFileSync(path.join(sandbox.backupDir, good), 'utf8'), bytes);
      for (const barrier of [BARRIER, SECOND_BARRIER]) {
        assert.deepEqual(readdirSync(barrier(sandbox.backupDir)), ['README.txt']);
      }
      const after = await run([], {}, checkout(commit, where));
      assert.deepEqual([after.code, after.stdout], [EXIT.busy, BUSY], 'and it works no more');
    });
  });
}

it('a run of the new code that is working keeps every earlier version out', async () => {
  mkdirSync(sandbox.backupDir, { recursive: true });
  const working = spawn(process.execPath, [sandbox.cli], {
    env: { ...env, FAKE_DOCKER_MODE: 'interrupt' },
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => working.on('close', resolve));
  try {
    await waitFor(dumping);
    const calls = readDockerLog(sandbox).length;
    for (const [what, commit, , where] of VERSIONS) {
      const result = await run([], {}, checkout(commit, where));
      assert.deepEqual([result.code, result.stdout], [EXIT.busy, BUSY], what);
    }
    assert.equal(readDockerLog(sandbox).length, calls);
    assert.equal(existsSync(path.join(sandbox.backupDir, 'meta', FAMILY_STATE_NAME)), false);
  } finally {
    working.kill('SIGTERM');
    await exited;
  }
});
