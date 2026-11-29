// @vitest-environment node
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../emoji-us-batches';
import {
  planUsBatches,
  snapshotFromInput,
  changedUsBatches,
  entryOf,
  parseUsCandidates,
  readJsonFile,
  type ManifestEntry,
  type OtherSource,
} from './emoji-us-batches';
import { STAGED_WRITE_ENV } from './staged-write';

// AGE-1465 #30 for the US sheets and #11 for the write path. The US IDs come from the ledger, so a
// changed sheet under a held ID is refused, and a generator writes only under the staged wrapper.

const DOCS = fileURLToPath(new URL('../../docs/emoji-batches/', import.meta.url));
const readDocs = (name: string) => JSON.parse(readFileSync(`${DOCS}${name}`, 'utf8')) as unknown;
const FILES = [
  'candidates-us.json',
  'candidates.json',
  'queue-candidates.json',
  'manifest.json',
  'catalog-snapshot-2026-11-25.json',
];

const manifest = readDocs('manifest.json') as ManifestEntry[];
const us = parseUsCandidates(readDocs('candidates-us.json'));
const snapshot = readDocs('catalog-snapshot-2026-11-25.json');
const candidatesJson = readDocs('candidates.json') as {
  redo: { name: string; nameEn: string }[];
  categories: { products: { name: string; nameEn: string }[] }[];
};
const queue = readDocs('queue-candidates.json') as { items: { name: string; nameEn: string }[] };
const OTHERS: OtherSource[] = [
  {
    source: 'candidates.json',
    names: [
      ...candidatesJson.redo,
      ...candidatesJson.categories.flatMap((g) => g.products),
    ].flatMap((p) => [p.name, p.nameEn]),
  },
  { source: 'queue-candidates.json', names: queue.items.flatMap((i) => [i.name, i.nameEn]) },
];
const plan = (file = us) => planUsBatches(file, snapshotFromInput(snapshot), OTHERS);

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function workdir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'us-sheets-'));
  dirs.push(dir);
  for (const name of FILES) copyFileSync(`${DOCS}${name}`, join(dir, name));
  return dir;
}

describe('changed US sheets are refused (AGE-1465 #30)', () => {
  it('the committed ledger and manifest agree: no sheet changed', () => {
    expect(changedUsBatches(manifest, plan())).toEqual([]);
  });

  it('a changed prompt hint under a held ID is detected', () => {
    const changed = structuredClone(us);
    changed.categories[0]!.products[0]!.hint = 'другая подсказка для промпта';
    expect(changedUsBatches(manifest, plan(changed))).toEqual(['batch-015']);
  });

  it('a changed composition (an extra product in the batch) is detected', () => {
    const changed = structuredClone(us);
    // Drop the first product of the first universal batch: that batch's cells move.
    changed.categories[0]!.products.shift();
    const ids = changedUsBatches(manifest, plan(changed));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((id) => /^(batch|text)-01[0-6]$/.test(id))).toBe(true);
  });

  it('the CLI refuses a write and a dry run alike, and leaves manifest.json unchanged', async () => {
    vi.stubEnv(STAGED_WRITE_ENV, '1');
    const dir = workdir();
    const candidates = JSON.parse(readFileSync(join(dir, 'candidates-us.json'), 'utf8'));
    candidates.categories[0].products[0].hint = 'другая подсказка для промпта';
    writeFileSync(join(dir, 'candidates-us.json'), JSON.stringify(candidates));
    const before = readFileSync(join(dir, 'manifest.json'), 'utf8');
    await expect(
      main(['--dir', dir, '--snapshot', join(dir, 'catalog-snapshot-2026-11-25.json')])
    ).rejects.toThrow(/new ID|held ID|changed under an ID/);
    await expect(
      main(['--dir', dir, '--snapshot', join(dir, 'catalog-snapshot-2026-11-25.json'), '--dry-run'])
    ).rejects.toThrow(/changed under an ID/);
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toBe(before);
  });
});

describe('a generator writes only under the staged wrapper (AGE-1465 #11)', () => {
  it('refuses a direct write without the wrapper, and writes nothing', async () => {
    vi.stubEnv(STAGED_WRITE_ENV, '');
    const dir = workdir();
    const before = readFileSync(join(dir, 'manifest.json'), 'utf8');
    await expect(
      main(['--dir', dir, '--snapshot', join(dir, 'catalog-snapshot-2026-11-25.json')])
    ).rejects.toThrow(/only through scripts\/emoji-rebuild-all\.sh/);
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toBe(before);
  });

  it('a dry run works without the wrapper', async () => {
    vi.stubEnv(STAGED_WRITE_ENV, '');
    const dir = workdir();
    expect(
      await main([
        '--dir',
        dir,
        '--snapshot',
        join(dir, 'catalog-snapshot-2026-11-25.json'),
        '--dry-run',
      ])
    ).toBe(0);
  });

  it('the parsed manifest is the committed one (the reference of --previous)', () => {
    expect(readJsonFile(`${DOCS}manifest.json`)).toEqual(manifest);
    expect(entryOf(plan()[0]!).batch).toBe('batch-015');
  });
});
