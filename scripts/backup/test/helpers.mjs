// Shared helpers for the backup tests. Every credential is generated at runtime and every
// file lives in a sandbox under the OS temp directory, outside the repository.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BACKUP_NAME_PATTERN,
  CONFIRMED_RECIPIENT_STATE_NAME,
  EXIT,
  LEDGER_NAME,
  LOCK_NAME,
  META_DIR,
  PROJECT_NAME,
  VERIFY_PICTURES,
} from '../constants.mjs';
import { FAMILY_TABLES, familyPart, REMOVALS_TABLE } from '../families.mjs';
import { loadConfig, readRecipient } from '../config.mjs';
import { PICTURE_TABLES, picturePart, PLACE_TABLE } from '../picture-calls.mjs';
import { LAUNCH_BARRIER, LAUNCH_BUSY, LAUNCH_FAILED, launchLocked } from '../lock.mjs';
import { reportBusy, reportFailure } from '../pipeline.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BACKUP_SRC = path.resolve(HERE, '..');
export const CLI = path.join(BACKUP_SRC, 'cli.mjs');
export const FAKE_DOCKER = path.join(HERE, 'fake-docker.mjs');
export const LOCK_WORKER = path.join(HERE, 'lock-worker.mjs');
export const RUN_LOCKED = path.join(HERE, 'run-locked.mjs');
chmodSync(FAKE_DOCKER, 0o755);

// Fixed clock for the tests: the new copy is named clickmoji-20261124T120000Z.dump.age.
export const NOW = new Date('2026-11-24T12:00:00.000Z');
export const NEW_NAME = 'clickmoji-20261124T120000Z.dump.age';

const AGE_ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function randomRecipient() {
  let text = 'age1';
  for (const byte of crypto.randomBytes(58)) text += AGE_ALPHABET[byte % 32];
  return text;
}

// Initializes an isolated synthetic project repository in a temp directory so tests exercise the
// real git/project-identity guards without ever touching the real clickmoji-shop checkout or backups.
// The copied scripts get `retentionTables` as their list, so no test depends on the real entries.
export function makeProjectRepo(
  repoDir,
  {
    gitignore = '/backups/\n',
    projectName = PROJECT_NAME,
    copyScripts = true,
    retentionTables = [],
  } = {}
) {
  mkdirSync(repoDir, { recursive: true });
  if (spawnSync('git', ['init', '-q', repoDir]).status !== 0) {
    throw new Error('git init failed in test sandbox');
  }
  writeFileSync(path.join(repoDir, '.gitignore'), gitignore);
  const toAdd = ['.gitignore'];
  if (projectName !== null) {
    writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: projectName }) + '\n');
    toAdd.push('package.json');
  }
  if (copyScripts) {
    const destScripts = path.join(repoDir, 'scripts', 'backup');
    cpSync(BACKUP_SRC, destScripts, {
      recursive: true,
      filter: (src) => path.basename(src) !== 'test',
    });
    writeFileSync(
      path.join(destScripts, 'retention-tables.mjs'),
      `export const RETENTION_TABLES = ${JSON.stringify(retentionTables)};\n`
    );
    toAdd.push('scripts/backup');
  }
  if (spawnSync('git', ['-C', repoDir, 'add', ...toAdd]).status !== 0) {
    throw new Error('git add failed in test sandbox');
  }
  if (
    spawnSync('git', [
      '-C',
      repoDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@e.invalid',
      'commit',
      '-q',
      '-m',
      'init',
    ]).status !== 0
  ) {
    throw new Error('git commit failed in test sandbox');
  }
  return {
    repo: repoDir,
    backupDir: path.join(repoDir, 'backups'),
    cli: path.join(repoDir, 'scripts', 'backup', 'cli.mjs'),
  };
}

export function makeSandbox({ retentionTables = [] } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'clickmoji-backup-test-'));
  const tmp = path.join(root, 'tmp');
  mkdirSync(tmp);
  const repoInfo = makeProjectRepo(path.join(root, 'repo'), { retentionTables });
  const recipientFile = path.join(root, 'recipient.txt');
  writeFileSync(recipientFile, `# test recipient\n${randomRecipient()}\n`);
  return {
    root,
    tmp,
    repo: repoInfo.repo,
    cli: repoInfo.cli,
    backupDir: repoInfo.backupDir,
    statusFile: path.join(root, 'status.log'),
    logFile: path.join(root, 'docker.log'),
    dockerState: path.join(root, 'docker-state'),
    daemonLog: path.join(root, 'daemon.log'),
    recipientFile,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function fixtureUrl(address, username, password) {
  const url = new URL(address);
  url.username = username;
  url.password = password;
  return url.href;
}

// A database address that exists only in memory: the host is reserved (.invalid) and the
// password is random on every call.
export function syntheticDatabase() {
  const password = crypto.randomBytes(12).toString('hex');
  const host = 'synthetic-db.test.invalid';
  return {
    url: fixtureUrl(
      `postgresql://${host}:5432/clickmoji?sslmode=require&schema=public`,
      'app_user',
      password
    ),
    password,
    host,
  };
}

export function envFor(sandbox, db, extra = {}) {
  return {
    PATH: process.env.PATH,
    TMPDIR: sandbox.tmp,
    DATABASE_URL: db.url,
    BACKUP_DIR: sandbox.backupDir,
    BACKUP_STATUS_FILE: sandbox.statusFile,
    BACKUP_ENCRYPT: '1',
    BACKUP_AGE_RECIPIENT_FILE: sandbox.recipientFile,
    BACKUP_DOCKER_BIN: FAKE_DOCKER,
    FAKE_DOCKER_LOG: sandbox.logFile,
    FAKE_DOCKER_STATE: sandbox.dockerState,
    FAKE_DAEMON_LOG: sandbox.daemonLog,
    FAKE_WATCH_LOCK: LOCK(sandbox.backupDir),
    FAKE_WATCH_LEDGER: path.join(sandbox.backupDir, LEDGER_NAME),
    ...extra,
  };
}

// Containers the fake daemon still knows about (killed clients leave theirs behind).
export function containersLeft(sandbox) {
  const dir = path.join(sandbox.dockerState, 'containers');
  return existsSync(dir) ? readdirSync(dir) : [];
}

// Anonymous volumes that a removal left behind in the fake daemon.
export function volumesLeft(sandbox) {
  const dir = path.join(sandbox.dockerState, 'volumes');
  return existsSync(dir) ? readdirSync(dir) : [];
}

// Removals the fake daemon performed, in order.
export function removalEvents(sandbox) {
  const file = path.join(sandbox.dockerState, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function daemonLog(sandbox) {
  return existsSync(sandbox.daemonLog) ? readFileSync(sandbox.daemonLog, 'utf8') : '';
}

// One backup run with the fake docker, as the lock holder in a child process (the way cli.mjs runs
// it). `child` is the writer; `done` resolves to the run's result. A run that finds the lock held
// reports busy, exactly as cli.mjs does.
export function startLockedRun({
  mode = 'backup',
  backupDir,
  env,
  now = NOW,
  tempRoot,
  allowRowDrop = false,
  confirmFile = null,
  confirmSha256 = null,
  projectRoot,
  retentionTables = [],
}) {
  const child = launchLocked(backupDir, [process.execPath, RUN_LOCKED], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {}); // a launcher that never ran has no stdin reader
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', () => {});
  child.stdin.end(
    JSON.stringify({
      mode,
      env,
      now: now.toISOString(),
      tempRoot,
      allowRowDrop,
      confirmFile,
      confirmSha256,
      projectRoot,
      retentionTables,
    })
  );
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === LAUNCH_BUSY || code === LAUNCH_FAILED) {
        resolve(reportBusy(loadConfig(env), () => now));
        return;
      }
      if (code === LAUNCH_BARRIER) {
        resolve(reportFailure(loadConfig(env), 'barrier', EXIT.failed, () => now));
        return;
      }
      // A writer killed before it printed its result has no line: that is null, not an error.
      const line = stdout.trim().split('\n').pop();
      resolve(line ? JSON.parse(line) : null);
    });
  });
  return { child, done };
}

// Runs one fake-docker backup as the lock holder and returns its result.
export function runWithFake(
  sandbox,
  db,
  extra = {},
  now = NOW,
  { allowRowDrop = false, projectRoot = sandbox.repo, retentionTables = [] } = {}
) {
  const env = envFor(sandbox, db, extra);
  return startLockedRun({
    backupDir: env.BACKUP_DIR,
    env,
    now,
    tempRoot: sandbox.tmp,
    allowRowDrop,
    projectRoot,
    retentionTables,
  }).done;
}

export function runConfirmWithFake(
  sandbox,
  confirmFile,
  extra = {},
  now = NOW,
  { projectRoot = sandbox.repo, sha256 = undefined } = {}
) {
  const env = {
    PATH: process.env.PATH,
    BACKUP_DIR: sandbox.backupDir,
    BACKUP_STATUS_FILE: sandbox.statusFile,
    ...extra,
  };
  let resolvedSha256 = sha256;
  if (resolvedSha256 === undefined) {
    const targetPath = path.join(sandbox.backupDir, confirmFile);
    resolvedSha256 = existsSync(targetPath)
      ? crypto.createHash('sha256').update(readFileSync(targetPath)).digest('hex')
      : '0'.repeat(64);
  }
  return startLockedRun({
    mode: 'confirm',
    backupDir: env.BACKUP_DIR,
    env,
    now,
    confirmFile,
    confirmSha256: resolvedSha256,
    projectRoot,
  }).done;
}

// Spawns the real CLI and captures what it prints.
export function runCli(env, args = [], { cwd = undefined, cli = CLI } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

// Records a durable confirmed-recipient policy matching recipientFile for steady-state tests
// that seed already-established encrypted backups.
export function seedConfirmedRecipient(backupDir, recipientFile, confirmedFile = null) {
  mkdirSync(path.join(backupDir, META_DIR), { recursive: true, mode: 0o700 });
  const key = readRecipient(readFileSync(recipientFile, 'utf8'));
  const recipientSha256 = crypto.createHash('sha256').update(key).digest('hex');
  const file =
    confirmedFile ??
    `clickmoji-${NOW.toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z')}.dump.age`;
  writeFileSync(
    path.join(backupDir, META_DIR, CONFIRMED_RECIPIENT_STATE_NAME),
    JSON.stringify({
      version: 1,
      recipientSha256,
      confirmedAt: NOW.toISOString(),
      file,
      sha256: 'a'.repeat(64),
    }),
    { mode: 0o600 }
  );
  return recipientSha256;
}

// The counts of a database that has the tables of the families and nothing in them.
export const NO_FAMILIES = Object.fromEntries(
  [...FAMILY_TABLES, REMOVALS_TABLE].map((table) => [table, 0])
);

// The same for the tables of the picture budget: the place has its one row.
export const NO_PICTURES = Object.fromEntries(
  PICTURE_TABLES.map((table) => [table, table === PLACE_TABLE ? 1 : 0])
);

// Old copies, going back from NOW, with committed acceptance metadata.
// When `legacy` is true, writes the prior-version metadata shape (without `encrypted`).
// `verify` is that of the code before the check of the photo references, unless `checked` is set: then
// it is the present mark, with the parts of a database without families and without picture calls.
export function seedBackups(
  backupDir,
  count,
  {
    counts = null,
    encrypted = true,
    startDay = 1,
    legacy = false,
    recipientFile = null,
    checked = false,
  } = {}
) {
  mkdirSync(path.join(backupDir, 'meta'), { recursive: true, mode: 0o700 });
  const recipientSha256 =
    encrypted && recipientFile ? seedConfirmedRecipient(backupDir, recipientFile) : null;
  const names = [];
  const suffix = encrypted ? '.dump.age' : '.dump';
  for (let i = 0; i < count; i += 1) {
    const day = startDay + i;
    const when = new Date(NOW.getTime() - day * 86_400_000);
    const iso = when
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');
    const name = `clickmoji-${iso}${suffix}`;
    const body = `old ${day}`;
    writeFileSync(path.join(backupDir, name), body, { mode: 0o600 });
    names.push(name);
    const rowCounts = {
      ...(checked ? { ...NO_FAMILIES, ...NO_PICTURES } : {}),
      ...(i === 0 && counts ? counts : {}),
    };
    const sizeBytes = Buffer.byteLength(body);
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    const meta = legacy
      ? {
          name,
          createdAt: when.toISOString(),
          sizeBytes,
          sha256: hash,
          verify: 'ok',
          migration: '20261101000000_init',
          counts: rowCounts,
          flagged: [],
        }
      : {
          name,
          encrypted,
          sizeBytes,
          sha256: hash,
          verify: checked ? VERIFY_PICTURES : 'ok',
          counts: rowCounts,
          ...(checked ? { families: familyPart([]), pictureCalls: picturePart([]) } : {}),
          ...(recipientSha256 ? { recipientSha256 } : {}),
        };
    writeFileSync(path.join(backupDir, 'meta', `${name}.json`), JSON.stringify(meta), {
      mode: 0o600,
    });
  }
  return names;
}

export function listCopies(backupDir) {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir)
    .filter((name) => BACKUP_NAME_PATTERN.test(name))
    .sort();
}

export function readStatus(sandbox) {
  return existsSync(sandbox.statusFile) ? readFileSync(sandbox.statusFile, 'utf8') : '';
}

export function readDockerLog(sandbox) {
  if (!existsSync(sandbox.logFile)) return [];
  return readFileSync(sandbox.logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export const LOCK = (backupDir) => path.join(backupDir, LOCK_NAME);
// Where earlier versions take their lock. The name is part of what they do, so it is spelled out.
export const BARRIER = (backupDir) => path.join(backupDir, '.backup.lock');
export const SECOND_BARRIER = (backupDir) => path.join(backupDir, '.backup.writer.lock');
export const THIRD_BARRIER = (backupDir) => path.join(backupDir, '.backup.families.lock');

// The launcher of every version from the first one (#156) up to the barrier, byte for byte.
// Do not update it with lock.mjs: it stands for code that cannot change.
export const EARLIER_LAUNCHER = `
use strict;
use warnings;
use Fcntl qw(:flock O_RDWR O_CREAT O_NOFOLLOW F_GETFD F_SETFD FD_CLOEXEC);
my ($path, @command) = @ARGV;
sysopen(my $fh, $path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600) or exit 70;
my @named = lstat($path) or exit 70;
my @opened = stat($fh) or exit 70;
exit 70 unless $named[0] == $opened[0] && $named[1] == $opened[1];
flock($fh, LOCK_EX | LOCK_NB) or exit 75;
fcntl($fh, F_SETFD, 0) or exit 70;
my $flags = fcntl($fh, F_GETFD, 0);
exit 70 if !defined $flags || ($flags & FD_CLOEXEC);
$ENV{'BACKUP_LOCK_FD'} = fileno($fh);
exec { $command[0] } @command or exit 70;
`;

// A writer process that holds the real backup lock until `gate` exists (or until it is killed).
// `report` resolves to its first JSON line (null when it never ran); `acquired` is true when it
// holds the lock; `exited` resolves when it has gone. `mode` is a lock-worker.mjs mode.
export function spawnLockHolder(backupDir, gate, mode = 'hold') {
  const child = launchLocked(backupDir, [process.execPath, LOCK_WORKER, backupDir, gate, mode], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let buffer = '';
  const report = new Promise((resolve) => {
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at !== -1) resolve(JSON.parse(buffer.slice(0, at)));
    });
    child.on('close', () => resolve(null));
  });
  const acquired = report.then((line) => line?.acquired === true);
  const exited = new Promise((resolve) => child.on('close', resolve));
  return { child, report, acquired, exited };
}

// True when no live process holds the backup lock. Probes by starting a writer that does nothing
// and exits, which needs the lock: a launcher refused as busy means it is held.
export function lockIsFree(backupDir) {
  return new Promise((resolve) => {
    const probe = launchLocked(backupDir, [process.execPath, '-e', ''], { stdio: 'ignore' });
    probe.on('error', () => resolve(false));
    probe.on('close', (code) => resolve(code === 0));
  });
}

// True while some other open file description holds an exclusive flock on the lock file. Used
// from child processes (the fake docker) that cannot take the Node lock object.
export function lockHeldSync(backupDir) {
  const probe = `open my $f, "<", $ARGV[0] or exit 2; exit(flock($f, LOCK_EX | LOCK_NB) ? 0 : 3);`;
  const result = spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e', probe, LOCK(backupDir)]);
  return result.status === 3;
}
