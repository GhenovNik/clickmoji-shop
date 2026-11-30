// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Failure injection for scripts/emoji-rebuild-all.sh (AGE-1465, Poco r1 B1, r2 B2). Each case runs the real
// script in a temporary copy of the repository layout. The three generators are a stand-in that writes
// new output into the staged copy, and cp/mv are wrapped so one chosen call fails. After a failure the
// previous batches/, refresh-ids.json and manifest.json must be byte-identical to before, and no stage,
// lock or backup may be left behind. The one exception is a failed copy-back: then the backup and the lock
// are kept, and the lock names the backup, so the rebuild refuses until the recovery has restored it.

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(SCRIPTS_DIR, 'emoji-rebuild-all.sh');
const RECOVER_SCRIPT = join(SCRIPTS_DIR, 'emoji-rebuild-recover.sh');

// Stand-in for scripts/emoji-batches.ts, emoji-us-batches.ts and emoji-refresh-batches.ts: it runs in the
// staged copy and writes the new output there.
const STUB_TSX = `#!/bin/bash
set -e
d=docs/emoji-batches
mkdir -p "$d/batches"
rm -f "$d"/batches/*
printf 'new batch\\n' > "$d/batches/new-batch.md"
printf '{"new":true}\\n' > "$d/manifest.json"
printf '{"new":[2]}\\n' > "$d/refresh-ids.json"
`;

// Wraps cp and mv. Fails when a line of $FAULTS_FILE names this command and an ERE that matches the
// arguments; otherwise runs the real command. A third field "kill" does not fail the command but
// SIGKILLs the rebuild script itself (the parent of this wrapper) before the command runs, so the
// EXIT trap never fires: the same state a killed process leaves behind (AGE-1465 #19).
const FAKE_COMMAND = `#!/bin/bash
name="$(basename "$0")"
args="$*"
while IFS=$'\\t' read -r cmd pattern action; do
  if [ "$cmd" = "$name" ] && [[ "$args" =~ $pattern ]]; then
    if [ "$action" = "kill" ]; then
      kill -9 "$PPID"
      exit 137
    fi
    echo "simulated I/O error: $name $args" >&2
    exit 1
  fi
done < "\${FAULTS_FILE:-/dev/null}"
exec "/bin/$name" "$@"
`;

interface Fixture {
  root: string;
  target: string;
  faults: string;
  fakeBin: string;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeExecutable(path: string, content: string) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function makeFixture(withRegistry: boolean, withBatches = true): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'emoji-rebuild-'));
  roots.push(root);
  const target = join(root, 'docs', 'emoji-batches');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(SCRIPT, join(root, 'scripts', 'emoji-rebuild-all.sh'));
  copyFileSync(RECOVER_SCRIPT, join(root, 'scripts', 'emoji-rebuild-recover.sh'));
  mkdirSync(join(target, 'batches'), { recursive: true });
  if (!withBatches) {
    rmSync(join(target, 'batches'), { recursive: true });
  } else {
    writeFileSync(join(target, 'batches', 'batch-1.md'), 'old batch 1\n');
    writeFileSync(join(target, 'batches', 'batch-2.md'), 'old batch 2\n');
  }
  writeFileSync(join(target, 'manifest.json'), '{"old":true}\n');
  if (withRegistry) {
    writeFileSync(join(target, 'refresh-ids.json'), '{"old":[1]}\n');
  }
  writeFileSync(join(root, 'snapshot.json'), '{}\n');
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  writeExecutable(join(root, 'node_modules', '.bin', 'tsx'), STUB_TSX);
  const fakeBin = join(root, 'fake');
  mkdirSync(fakeBin);
  writeExecutable(join(fakeBin, 'cp'), FAKE_COMMAND);
  writeExecutable(join(fakeBin, 'mv'), FAKE_COMMAND);
  const faults = join(root, 'faults.txt');
  writeFileSync(faults, '');
  return { root, target, faults, fakeBin };
}

type Fault = [command: 'cp' | 'mv', pattern: string, action?: 'kill'];

function runRebuild(fx: Fixture, faults: Fault[]) {
  writeFileSync(
    fx.faults,
    faults
      .map(([cmd, pattern, action]) => `${cmd}\t${pattern}${action ? `\t${action}` : ''}\n`)
      .join('')
  );
  return spawnSync('bash', [join(fx.root, 'scripts', 'emoji-rebuild-all.sh')], {
    cwd: fx.root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fx.fakeBin}:${process.env.PATH ?? ''}`,
      FAULTS_FILE: fx.faults,
      SNAPSHOT: join(fx.root, 'snapshot.json'),
    },
  });
}

// SHA-256 over every path and file content under dir; the same comparison as the reproducer's digest.
function digest(dir: string): string {
  if (!existsSync(dir)) {
    return 'missing';
  }
  const out = createHash('sha256');
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const rel = relative(dir, path);
      if (statSync(path).isDirectory()) {
        out.update(`dir ${rel}\n`);
        walk(path);
      } else {
        const fileHash = createHash('sha256').update(readFileSync(path)).digest('hex');
        out.update(`file ${rel} ${fileHash}\n`);
      }
    }
  };
  walk(dir);
  return out.digest('hex');
}

function leftovers(root: string): string[] {
  return readdirSync(root)
    .filter((name) => name.startsWith('.emoji-rebuild'))
    .sort();
}

describe('emoji-rebuild-all publish', () => {
  it('publishes a normal rebuild and leaves no stage, lock or backup (registry present)', () => {
    const fx = makeFixture(true);
    const result = runRebuild(fx, []);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('published docs/emoji-batches');
    expect(readdirSync(join(fx.target, 'batches'))).toEqual(['new-batch.md']);
    expect(readFileSync(join(fx.target, 'manifest.json'), 'utf8')).toBe('{"new":true}\n');
    expect(readFileSync(join(fx.target, 'refresh-ids.json'), 'utf8')).toBe('{"new":[2]}\n');
    expect(leftovers(fx.root)).toEqual([]);
  });

  it('publishes a normal rebuild when no registry existed before, and creates it', () => {
    const fx = makeFixture(false);
    const result = runRebuild(fx, []);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(fx.target, 'refresh-ids.json'), 'utf8')).toBe('{"new":[2]}\n');
    expect(leftovers(fx.root)).toEqual([]);
  });

  it('refuses when the previous batches/ is missing, and changes nothing', () => {
    const fx = makeFixture(true, false);
    const before = digest(fx.target);
    const result = runRebuild(fx, []);
    expect(result.status).not.toBe(0);
    expect(digest(fx.target)).toBe(before);
    expect(leftovers(fx.root)).toEqual([]);
  });

  // Each step of the publish has to fail cleanly. The first two faults hit the save step, which runs
  // before the first move, so it must leave the real docs untouched.
  const cases: Array<{ name: string; fault: Fault; needsRegistry?: boolean }> = [
    { name: 'saving the previous batches/ fails', fault: ['cp', 'previous/batches$'] },
    { name: 'saving the previous manifest.json fails', fault: ['cp', 'previous/manifest\\.json$'] },
    {
      name: 'saving the previous refresh-ids.json fails (the B1 defect)',
      fault: ['cp', 'previous/refresh-ids\\.json$'],
      needsRegistry: true,
    },
    { name: 'moving the previous batches/ aside fails', fault: ['mv', 'replaced-batches$'] },
    {
      name: 'publishing batches/ fails',
      fault: ['mv', 'emoji-rebuild-stage\\.[^ ]*/batches [^ ]*/docs/emoji-batches/batches$'],
    },
    {
      name: 'publishing refresh-ids.json fails',
      fault: ['mv', 'emoji-rebuild-stage\\.[^ ]*/refresh-ids\\.json [^ ]*/refresh-ids\\.json$'],
    },
    {
      name: 'publishing manifest.json fails',
      fault: ['mv', 'emoji-rebuild-stage\\.[^ ]*/manifest\\.json [^ ]*/manifest\\.json$'],
    },
  ];

  for (const withRegistry of [true, false]) {
    for (const c of cases) {
      if (c.needsRegistry && !withRegistry) {
        continue;
      }
      it(`${c.name} (registry ${withRegistry ? 'present' : 'absent'}): previous output is unchanged`, () => {
        const fx = makeFixture(withRegistry);
        const before = digest(fx.target);
        const result = runRebuild(fx, [c.fault]);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('simulated I/O error');
        expect(digest(fx.target)).toBe(before);
        expect(leftovers(fx.root)).toEqual([]);
      });
    }
  }

  it('keeps and names the backup when the copy-back also fails, and the backup is whole', () => {
    const fx = makeFixture(true);
    const before = digest(fx.target);
    const result = runRebuild(fx, [
      ['mv', 'emoji-rebuild-stage\\.[^ ]*/manifest\\.json [^ ]*/manifest\\.json$'],
      ['cp', 'previous/refresh-ids\\.json [^ ]*/docs/emoji-batches/refresh-ids\\.json$'],
    ]);
    expect(result.status).not.toBe(0);
    const named = /automatic rollback failed; the previous output is kept in (\S+) \(/.exec(
      result.stderr
    );
    expect(named, result.stderr).not.toBeNull();
    const backup = named![1];
    // AGE-1465 Poco r2 B2: the lock is kept too, with rollback-incomplete naming this backup.
    expect(leftovers(fx.root)).toEqual([basename(backup), '.emoji-rebuild.lock'].sort());
    expect(digest(join(backup, 'previous'))).toBe(before);
  });
});

// AGE-1465 #19: a SIGKILL skips the EXIT trap. The lock then stays, and the supported way out is
// scripts/emoji-rebuild-recover.sh. These cases kill the real script mid-run (the fake mv sends
// SIGKILL to it) and check, in order: what is left behind, that the next rebuild refuses without
// touching anything, and that the recovery restores the previous output byte for byte.
describe('emoji-rebuild-all after SIGKILL (AGE-1465 #19)', () => {
  const STAGE_BATCHES = 'emoji-rebuild-stage\\.[^ ]*/batches [^ ]*/docs/emoji-batches/batches$';
  const killDuringPublish: Fault = ['mv', STAGE_BATCHES, 'kill'];
  const killDuringBackup: Fault = ['cp', 'previous/manifest\\.json$', 'kill'];

  function runRecover(fx: Fixture) {
    return spawnSync('bash', [join(fx.root, 'scripts', 'emoji-rebuild-recover.sh')], {
      cwd: fx.root,
      encoding: 'utf8',
    });
  }

  const lockOf = (fx: Fixture) => join(fx.root, '.emoji-rebuild.lock');

  it('leaves the lock with the owner and a whole backup, and the live output half published', () => {
    const fx = makeFixture(true);
    const before = digest(fx.target);
    const killed = runRebuild(fx, [killDuringPublish]);
    expect(killed.signal).toBe('SIGKILL');

    expect(Number(readFileSync(join(lockOf(fx), 'owner'), 'utf8').trim())).toBeGreaterThan(0);
    const backup = readFileSync(join(lockOf(fx), 'backup'), 'utf8').trim();
    expect(digest(join(backup, 'previous'))).toBe(before);
    // The previous batches/ was moved aside and the new one never arrived.
    expect(existsSync(join(fx.target, 'batches'))).toBe(false);
    expect(digest(fx.target)).not.toBe(before);
  });

  it('refuses the next rebuild while the lock is left, names the owner, the backup and the recovery, and changes nothing', () => {
    const fx = makeFixture(true);
    runRebuild(fx, [killDuringPublish]);
    const owner = readFileSync(join(lockOf(fx), 'owner'), 'utf8').trim();
    const backup = readFileSync(join(lockOf(fx), 'backup'), 'utf8').trim();
    const stateAfterKill = digest(fx.target);
    const leftBefore = leftovers(fx.root);

    const retry = runRebuild(fx, []);

    expect(retry.status).toBe(1);
    expect(retry.stderr).toContain(`pid ${owner}`);
    expect(retry.stderr).toContain('not running');
    expect(retry.stderr).toContain(backup);
    expect(retry.stderr).toContain('scripts/emoji-rebuild-recover.sh');
    expect(digest(fx.target)).toBe(stateAfterKill);
    expect(leftovers(fx.root)).toEqual(leftBefore);
    expect(existsSync(lockOf(fx))).toBe(true);
  });

  it('recovers the previous output byte for byte, clears the lock, and a new rebuild then succeeds', () => {
    const fx = makeFixture(true);
    const before = digest(fx.target);
    runRebuild(fx, [killDuringPublish]);

    const recovered = runRecover(fx);

    expect(recovered.status, recovered.stderr).toBe(0);
    expect(recovered.stdout).toContain('restored the previous');
    expect(digest(fx.target)).toBe(before);
    expect(leftovers(fx.root)).toEqual([]);

    const again = runRebuild(fx, []);
    expect(again.status, again.stderr).toBe(0);
    expect(readFileSync(join(fx.target, 'manifest.json'), 'utf8')).toBe('{"new":true}\n');
  });

  it('recovers when no registry existed before: the registry the run may have published is removed', () => {
    const fx = makeFixture(false);
    const before = digest(fx.target);
    // Killed after batches/ moved in, before the registry: put a registry in place as a later move would.
    runRebuild(fx, [killDuringPublish]);
    writeFileSync(join(fx.target, 'refresh-ids.json'), '{"new":[2]}\n');

    const recovered = runRecover(fx);

    expect(recovered.status, recovered.stderr).toBe(0);
    expect(existsSync(join(fx.target, 'refresh-ids.json'))).toBe(false);
    expect(digest(fx.target)).toBe(before);
    expect(leftovers(fx.root)).toEqual([]);
  });

  it('leaves the live output alone when the run was killed before publishing, and clears the lock', () => {
    const fx = makeFixture(true);
    const before = digest(fx.target);
    const killed = runRebuild(fx, [killDuringBackup]);
    expect(killed.signal).toBe('SIGKILL');
    // The path is recorded only after the backup is whole, so an incomplete backup is never named.
    expect(existsSync(join(lockOf(fx), 'backup'))).toBe(false);
    expect(digest(fx.target)).toBe(before);

    const recovered = runRecover(fx);

    expect(recovered.status, recovered.stderr).toBe(0);
    expect(recovered.stdout).toContain('had not started to publish');
    expect(digest(fx.target)).toBe(before);
    expect(existsSync(lockOf(fx))).toBe(false);
    const rest = leftovers(fx.root);
    expect(rest.every((name) => name.startsWith('.emoji-rebuild-backup.'))).toBe(true);
    // The unfinished backup folder is reported, not deleted: it could be an earlier rollback's copy.
    expect(recovered.stdout).toContain('left in place');
  });

  it('refuses to recover while the lock owner is still running, and changes nothing', () => {
    const fx = makeFixture(true);
    mkdirSync(lockOf(fx));
    writeFileSync(join(lockOf(fx), 'owner'), `${process.pid}\n`);
    const before = digest(fx.target);

    const recovered = runRecover(fx);

    expect(recovered.status).toBe(1);
    expect(recovered.stderr).toContain(`process ${process.pid} is running`);
    expect(digest(fx.target)).toBe(before);
    expect(existsSync(lockOf(fx))).toBe(true);
  });

  it('refuses a lock without a readable owner, and an incomplete or foreign backup, and changes nothing', () => {
    const fx = makeFixture(true);
    const before = digest(fx.target);
    mkdirSync(lockOf(fx));
    expect(runRecover(fx).stderr).toContain('no readable owner pid');

    // A dead owner (pid 2147483646 is not a process) with a backup path outside the repository.
    writeFileSync(join(lockOf(fx), 'owner'), '2147483646\n');
    writeFileSync(join(lockOf(fx), 'backup'), '/tmp/elsewhere\n');
    const foreign = runRecover(fx);
    expect(foreign.status).toBe(1);
    expect(foreign.stderr).toContain('not a .emoji-rebuild-backup.* folder');

    // The right place, but a backup without its manifest.
    const hollow = join(fx.root, '.emoji-rebuild-backup.hollow');
    mkdirSync(join(hollow, 'previous', 'batches'), { recursive: true });
    writeFileSync(join(lockOf(fx), 'backup'), `${hollow}\n`);
    const incomplete = runRecover(fx);
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain('incomplete');

    expect(digest(fx.target)).toBe(before);
    expect(existsSync(lockOf(fx))).toBe(true);
    expect(existsSync(hollow)).toBe(true);
  });

  it('refuses a second recovery while another holds the recovering marker, and changes nothing (AGE-1465 #21)', () => {
    const fx = makeFixture(true);
    runRebuild(fx, [killDuringPublish]);
    const halfPublished = digest(fx.target);
    const leftBefore = leftovers(fx.root);
    mkdirSync(join(lockOf(fx), 'recovering'));
    writeFileSync(join(lockOf(fx), 'recovering', 'owner'), `${process.pid}\n`);

    const second = runRecover(fx);

    expect(second.status).toBe(1);
    expect(second.stderr).toContain('another recovery holds');
    expect(digest(fx.target)).toBe(halfPublished);
    expect(leftovers(fx.root)).toEqual(leftBefore);
    // The refused recovery must not remove the marker that belongs to the other one.
    expect(existsSync(join(lockOf(fx), 'recovering'))).toBe(true);
  });

  it('refuses recovery when the backup record exists but cannot be read, and keeps the lock (AGE-1465 #23)', () => {
    const fx = makeFixture(true);
    runRebuild(fx, [killDuringPublish]);
    const halfPublished = digest(fx.target);
    rmSync(join(lockOf(fx), 'backup'));
    mkdirSync(join(lockOf(fx), 'backup'));

    const recovered = runRecover(fx);

    expect(recovered.status).toBe(1);
    expect(recovered.stderr).toContain('is present but unreadable');
    expect(digest(fx.target)).toBe(halfPublished);
    expect(existsSync(lockOf(fx))).toBe(true);
    expect(existsSync(join(lockOf(fx), 'recovering'))).toBe(false);
  });

  it('refuses recovery when the backup record is empty, and changes nothing (AGE-1465 #23)', () => {
    const fx = makeFixture(true);
    runRebuild(fx, [killDuringPublish]);
    const halfPublished = digest(fx.target);
    writeFileSync(join(lockOf(fx), 'backup'), '');

    const recovered = runRecover(fx);

    expect(recovered.status).toBe(1);
    expect(recovered.stderr).toContain('is empty');
    expect(digest(fx.target)).toBe(halfPublished);
    expect(existsSync(lockOf(fx))).toBe(true);
  });

  it('refuses recovery when the backup contains a symlink, and changes nothing (AGE-1465 #22)', () => {
    const fx = makeFixture(true);
    runRebuild(fx, [killDuringPublish]);
    const backup = readFileSync(join(lockOf(fx), 'backup'), 'utf8').trim();
    symlinkSync('/etc/hosts', join(backup, 'previous', 'batches', 'link'));
    const halfPublished = digest(fx.target);

    const recovered = runRecover(fx);

    expect(recovered.status).toBe(1);
    expect(recovered.stderr).toContain('contains a symlink');
    expect(digest(fx.target)).toBe(halfPublished);
    expect(existsSync(lockOf(fx))).toBe(true);
  });

  it('refuses recovery when the backup has no registry record, and changes nothing (AGE-1465 #22)', () => {
    const fx = makeFixture(true);
    runRebuild(fx, [killDuringPublish]);
    const backup = readFileSync(join(lockOf(fx), 'backup'), 'utf8').trim();
    rmSync(join(backup, 'registry-state'));
    const halfPublished = digest(fx.target);

    const recovered = runRecover(fx);

    expect(recovered.status).toBe(1);
    expect(recovered.stderr).toContain('no readable registry record');
    expect(digest(fx.target)).toBe(halfPublished);
    expect(existsSync(lockOf(fx))).toBe(true);
  });

  it('has nothing to recover without a lock', () => {
    const fx = makeFixture(true);
    const before = digest(fx.target);
    const recovered = runRecover(fx);
    expect(recovered.status).toBe(1);
    expect(recovered.stderr).toContain('nothing to recover');
    expect(digest(fx.target)).toBe(before);
  });
});

// AGE-1465 Poco r2 B2: a rollback that did not finish keeps the lock, with rollback-incomplete naming the
// backup. The next rebuild refuses without changing anything. The recovery restores the whole backup,
// checks it, and only then removes the lock. A failed recovery keeps the lock and the backup.
describe('emoji-rebuild-all after a failed rollback (AGE-1465 Poco r2 B2)', () => {
  const lockOf = (fx: Fixture) => join(fx.root, '.emoji-rebuild.lock');
  const manifestFault: Fault = [
    'mv',
    'emoji-rebuild-stage\\.[^ ]*/manifest\\.json [^ ]*/manifest\\.json$',
  ];

  function runRecoverWith(fx: Fixture, faults: Fault[]) {
    writeFileSync(fx.faults, faults.map(([cmd, pattern]) => `${cmd}\t${pattern}\n`).join(''));
    return spawnSync('bash', [join(fx.root, 'scripts', 'emoji-rebuild-recover.sh')], {
      cwd: fx.root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fx.fakeBin}:${process.env.PATH ?? ''}`,
        FAULTS_FILE: fx.faults,
      },
    });
  }

  // Publish fails at manifest.json; the rollback then fails while copying the previous output back.
  const cases: Array<{ registry: boolean; rollbackFault: Fault }> = [
    {
      registry: true,
      rollbackFault: [
        'cp',
        'previous/refresh-ids\\.json [^ ]*/docs/emoji-batches/refresh-ids\\.json$',
      ],
    },
    {
      registry: false,
      rollbackFault: ['cp', 'previous/batches [^ ]*/docs/emoji-batches/batches$'],
    },
  ];

  for (const c of cases) {
    const label = `registry ${c.registry ? 'present' : 'absent'}`;

    it(`${label}: the rebuild refuses without changing anything while the rollback is incomplete`, () => {
      const fx = makeFixture(c.registry);
      const before = digest(fx.target);
      const publish = runRebuild(fx, [manifestFault, c.rollbackFault]);
      expect(publish.status).not.toBe(0);
      expect(publish.stderr).toContain('automatic rollback failed');
      expect(existsSync(join(lockOf(fx), 'rollback-incomplete'))).toBe(true);
      const backup = readFileSync(join(lockOf(fx), 'backup'), 'utf8').trim();
      const mixed = digest(fx.target);
      expect(mixed).not.toBe(before);
      const leftBefore = leftovers(fx.root);

      const retry = runRebuild(fx, []);

      expect(retry.status).toBe(1);
      expect(retry.stderr).toContain('scripts/emoji-rebuild-recover.sh');
      expect(retry.stderr).toContain(backup);
      expect(digest(fx.target)).toBe(mixed);
      expect(leftovers(fx.root)).toEqual(leftBefore);
      expect(existsSync(lockOf(fx))).toBe(true);
      expect(digest(join(backup, 'previous'))).toBe(before);
    });

    it(`${label}: a failed recovery keeps the lock and the backup; the next recovery restores byte for byte and the rebuild is allowed again`, () => {
      const fx = makeFixture(c.registry);
      const before = digest(fx.target);
      runRebuild(fx, [manifestFault, c.rollbackFault]);
      const backup = readFileSync(join(lockOf(fx), 'backup'), 'utf8').trim();

      // The recovery's own copy of batches/ fails.
      const failedRecovery = runRecoverWith(fx, [
        ['cp', 'previous/batches [^ ]*/docs/emoji-batches/batches$'],
      ]);
      expect(failedRecovery.status).toBe(1);
      expect(failedRecovery.stderr).toContain('copying batches/ back failed');
      expect(existsSync(lockOf(fx))).toBe(true);
      expect(existsSync(join(lockOf(fx), 'rollback-incomplete'))).toBe(true);
      expect(digest(join(backup, 'previous'))).toBe(before);

      const recovered = runRecoverWith(fx, []);
      expect(recovered.status, recovered.stderr).toBe(0);
      expect(recovered.stdout).toContain('restored the previous');
      expect(digest(fx.target)).toBe(before);
      expect(existsSync(lockOf(fx))).toBe(false);
      expect(leftovers(fx.root)).toEqual([]);

      const again = runRebuild(fx, []);
      expect(again.status, again.stderr).toBe(0);
      expect(readFileSync(join(fx.target, 'manifest.json'), 'utf8')).toBe('{"new":true}\n');
    });
  }
});
