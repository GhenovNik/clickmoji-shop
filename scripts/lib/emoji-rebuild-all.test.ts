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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Failure injection for scripts/emoji-rebuild-all.sh (AGE-1465, Poco r1 B1). Each case runs the real
// script in a temporary copy of the repository layout. The three generators are a stand-in that writes
// new output into the staged copy, and cp/mv are wrapped so one chosen call fails. After a failure the
// previous batches/, refresh-ids.json and manifest.json must be byte-identical to before, and no stage,
// lock or backup may be left behind. The one exception is a failed copy-back: then the backup is kept
// and its path is named in the output.

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'emoji-rebuild-all.sh');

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
// arguments; otherwise runs the real command.
const FAKE_COMMAND = `#!/bin/bash
name="$(basename "$0")"
args="$*"
while IFS=$'\\t' read -r cmd pattern; do
  if [ "$cmd" = "$name" ] && [[ "$args" =~ $pattern ]]; then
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

type Fault = [command: 'cp' | 'mv', pattern: string];

function runRebuild(fx: Fixture, faults: Fault[]) {
  writeFileSync(fx.faults, faults.map(([cmd, pattern]) => `${cmd}\t${pattern}\n`).join(''));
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
    expect(leftovers(fx.root)).toEqual([basename(backup)]);
    expect(digest(join(backup, 'previous'))).toBe(before);
  });
});
