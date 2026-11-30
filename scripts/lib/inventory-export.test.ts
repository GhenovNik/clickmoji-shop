// @vitest-environment node
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExportRefused, prepareExportTarget, writeExportNoOverwrite } from './inventory-export';

// AGE-1465 #28: the export goes only to a new file in a private folder the operator owns, outside the
// repository, and an existing file is never replaced. Each refusal happens before anything is written.

// The temp folder is resolved to its real path first, because on macOS /var is a link to /private/var.
const roots: string[] = [];
function folder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-export-')));
  roots.push(root);
  chmodSync(root, 0o700);
  return root;
}
// The repository used by the tests: a folder of its own, so a destination inside it is refused.
const repo = () => folder();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('prepareExportTarget refuses before any write (AGE-1465 #28)', () => {
  it('accepts a new file in a private folder outside the repository', () => {
    const dir = folder();
    const dest = prepareExportTarget(join(dir, 'inventory.json'), { repoRoot: repo() });
    expect(dest).toBe(join(dir, 'inventory.json'));
  });

  it('refuses an existing file and leaves it unchanged', () => {
    const dir = folder();
    const target = join(dir, 'inventory.json');
    writeFileSync(target, 'keep me');
    expect(() => prepareExportTarget(target, { repoRoot: repo() })).toThrow(ExportRefused);
    expect(readFileSync(target, 'utf8')).toBe('keep me');
  });

  it('refuses a destination inside the repository', () => {
    const repoRoot = repo();
    expect(() => prepareExportTarget(join(repoRoot, 'inventory.json'), { repoRoot })).toThrow(
      /outside the repository/
    );
  });

  it('refuses a folder that does not exist, instead of creating it', () => {
    const dir = folder();
    expect(() =>
      prepareExportTarget(join(dir, 'missing', 'inventory.json'), { repoRoot: repo() })
    ).toThrow(/must already exist/);
    expect(existsSync(join(dir, 'missing'))).toBe(false);
  });

  it('refuses a folder writable by group or others', () => {
    const dir = folder();
    chmodSync(dir, 0o775);
    expect(() => prepareExportTarget(join(dir, 'inventory.json'), { repoRoot: repo() })).toThrow(
      /writable by group or others/
    );
  });

  it('refuses a folder that belongs to another user', () => {
    const dir = folder();
    const owner = statSync(dir).uid;
    expect(() =>
      prepareExportTarget(join(dir, 'inventory.json'), { repoRoot: repo(), uid: owner + 1 })
    ).toThrow(/belong to the user/);
  });

  it('refuses a folder reached through a link', () => {
    const real = folder();
    const link = join(folder(), 'link');
    symlinkSync(real, link);
    expect(() => prepareExportTarget(join(link, 'inventory.json'), { repoRoot: repo() })).toThrow(
      /not a real folder|must not pass through a link/
    );
  });

  it('refuses a name that is not a plain *.json file name', () => {
    const dir = folder();
    for (const name of ['.hidden.json', 'inventory.txt', 'in ventory.json']) {
      expect(() => prepareExportTarget(join(dir, name), { repoRoot: repo() })).toThrow(
        /plain \*\.json/
      );
    }
  });
});

describe('writeExportNoOverwrite', () => {
  it('writes the content into a new private file and leaves no temporary file', () => {
    const dir = folder();
    const dest = writeExportNoOverwrite(join(dir, 'inventory.json'), '{"ok":true}\n', {
      repoRoot: repo(),
    });
    expect(readFileSync(dest, 'utf8')).toBe('{"ok":true}\n');
    expect(statSync(dest).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['inventory.json']);
  });

  it('refuses a file that already exists and keeps its content', () => {
    const dir = folder();
    const target = join(dir, 'inventory.json');
    writeFileSync(target, 'appeared first');
    expect(() => writeExportNoOverwrite(target, 'new', { repoRoot: repo() })).toThrow(
      ExportRefused
    );
    expect(readFileSync(target, 'utf8')).toBe('appeared first');
    expect(readdirSync(dir)).toEqual(['inventory.json']);
  });

  it('a dangling link at the destination is not followed or replaced', () => {
    const dir = folder();
    const outside = join(folder(), 'outside.json');
    const target = join(dir, 'inventory.json');
    symlinkSync(outside, target);
    expect(() => writeExportNoOverwrite(target, 'new', { repoRoot: repo() })).toThrow(
      ExportRefused
    );
    expect(existsSync(outside)).toBe(false);
    expect(readdirSync(dir)).toEqual(['inventory.json']);
  });

  it('a refused folder writes nothing at all', () => {
    const dir = folder();
    chmodSync(dir, 0o777);
    expect(() =>
      writeExportNoOverwrite(join(dir, 'inventory.json'), 'new', { repoRoot: repo() })
    ).toThrow(ExportRefused);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a second run with the same name is refused, the first file is kept', () => {
    const dir = folder();
    const target = join(dir, 'inventory.json');
    writeExportNoOverwrite(target, 'first', { repoRoot: repo() });
    expect(() => writeExportNoOverwrite(target, 'second', { repoRoot: repo() })).toThrow(
      /never overwritten/
    );
    expect(readFileSync(target, 'utf8')).toBe('first');
  });
});
