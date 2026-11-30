// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertNoPendingRebuild } from '../emoji-import';

// AGE-1465 #17: an import must not read a manifest while a rebuild lock is left behind.
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'emoji-import-lock-'));
  roots.push(root);
  mkdirSync(join(root, 'docs', 'emoji-batches'), { recursive: true });
  return root;
}

describe('emoji-import pending rebuild guard (AGE-1465 #17)', () => {
  it('passes when no rebuild lock is present', () => {
    const root = makeRoot();
    expect(() => assertNoPendingRebuild(root)).not.toThrow();
  });

  it('refuses while the lock is present, even when its owner is gone', () => {
    const root = makeRoot();
    mkdirSync(join(root, '.emoji-rebuild.lock'));
    writeFileSync(join(root, '.emoji-rebuild.lock', 'owner'), '2147483646\n');
    expect(() => assertNoPendingRebuild(root)).toThrow(/emoji-rebuild-recover\.sh/);
  });

  it('refuses while the lock is present without any readable owner', () => {
    const root = makeRoot();
    mkdirSync(join(root, '.emoji-rebuild.lock'));
    expect(() => assertNoPendingRebuild(root)).toThrow(/незавершённая пересборка/);
  });
});
