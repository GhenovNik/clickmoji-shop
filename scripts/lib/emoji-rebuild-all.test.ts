// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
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
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The rebuild wrapper (AGE-1465): a failed step must leave docs/emoji-batches as it was, and a second
// rebuild must not remove the lock of a rebuild that is running.
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DOCS = join(ROOT, 'docs', 'emoji-batches');
const WRAPPER = join(ROOT, 'scripts', 'emoji-rebuild-all.sh');
const LOCK = join(ROOT, '.emoji-rebuild.lock');

// A digest of every file under the folder: its relative path and its bytes.
function digestOf(dir: string): string {
  const hash = createHash('sha256');
  const walk = (current: string, prefix: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const rel = `${prefix}${name}`;
      if (statSync(path).isDirectory()) {
        walk(path, `${rel}/`);
      } else {
        hash.update(rel);
        hash.update(readFileSync(path));
      }
    }
  };
  walk(dir, '');
  return hash.digest('hex');
}

function strayStages(): string[] {
  return readdirSync(ROOT).filter((name) => name.startsWith('.emoji-rebuild-stage.'));
}

describe('scripts/emoji-rebuild-all.sh (AGE-1465)', () => {
  it(
    'leaves the previous output unchanged when a step fails after the first one ran',
    { timeout: 180_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'rebuild-bad-snapshot-'));
      try {
        const snapshot = join(dir, 'snapshot.json');
        writeFileSync(snapshot, JSON.stringify({ categories: 'not a list' }));
        const before = digestOf(DOCS);

        const result = spawnSync('bash', [WRAPPER], {
          cwd: ROOT,
          env: { ...process.env, SNAPSHOT: snapshot },
          encoding: 'utf8',
        });

        expect(result.status).not.toBe(0);
        expect(digestOf(DOCS)).toBe(before);
        expect(existsSync(LOCK)).toBe(false);
        expect(strayStages()).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('refuses to run while another rebuild holds the lock, and leaves that lock in place', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rebuild-locked-'));
    mkdirSync(LOCK);
    try {
      const before = digestOf(DOCS);
      const result = spawnSync('bash', [WRAPPER], {
        cwd: ROOT,
        env: { ...process.env, SNAPSHOT: join(DOCS, 'catalog-snapshot-2026-11-25.json') },
        encoding: 'utf8',
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/another rebuild holds/);
      expect(existsSync(LOCK)).toBe(true);
      expect(digestOf(DOCS)).toBe(before);
    } finally {
      rmSync(LOCK, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
