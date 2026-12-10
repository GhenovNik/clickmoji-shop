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
  'refresh-ids.json',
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

  it('removing the first universal product detects each shifted universal sheet', () => {
    const changed = structuredClone(us);
    // Drop the first product of the first universal batch: that batch's cells move.
    changed.categories[0]!.products.shift();
    changed.universalBatchSizes![changed.universalBatchSizes!.length - 1] = 8;
    const ids = changedUsBatches(manifest, plan(changed));
    expect(ids).toEqual([
      'batch-015',
      'batch-016',
      'batch-017',
      'batch-018',
      'batch-019',
      'batch-020',
    ]);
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

// The import state of a product (create, or update-image bound to its id) is not part of a sheet: the
// drawn picture depends on the prompt, the names, the hint and the label. A fresh inventory taken after
// the first US import turns creates into id-bound updates (#19); that must not count as a changed sheet.
function inventoryWithImportedUsProduct() {
  const first = us.categories[0]!;
  const product = first.products[0]!;
  const source = snapshot as {
    categories: { name: string; products: { name: string; nameEn: string }[] }[];
  };
  return {
    format: 'clickmoji-catalog-inventory',
    version: 1,
    categories: source.categories.map((category) => ({
      name: category.name,
      products: [
        ...category.products.map((p, i) => ({
          id: `id-${category.name}-${i}`,
          name: p.name,
          nameEn: p.nameEn,
          variants: [],
        })),
        ...(category.name === first.category
          ? [{ id: 'us-1', name: product.name, nameEn: product.nameEn, variants: [] }]
          : []),
      ],
    })),
  };
}

describe('an imported US product is not a changed sheet (AGE-1465 #19 with #30)', () => {
  it('a create turned into an id-bound update-image keeps its sheet and its ID', () => {
    const batches = planUsBatches(
      { ...us, adoptProductIds: ['us-1'] },
      snapshotFromInput(inventoryWithImportedUsProduct()),
      OTHERS
    );
    const cell = batches[0]!.items[0]!;
    expect(cell).toMatchObject({ action: 'update-image', productId: 'us-1', refresh: true });
    expect(changedUsBatches(manifest, batches)).toEqual([]);
  });

  it('the rebuild refuses nothing when the inventory holds an imported US product', async () => {
    vi.stubEnv(STAGED_WRITE_ENV, '1');
    const dir = workdir();
    writeFileSync(
      join(dir, 'candidates-us.json'),
      JSON.stringify({ ...us, adoptProductIds: ['us-1'] })
    );
    const inventory = join(dir, 'inventory.json');
    writeFileSync(inventory, JSON.stringify(inventoryWithImportedUsProduct()));
    expect(await main(['--dir', dir, '--snapshot', inventory, '--dry-run'])).toBe(0);
  });

  it('a changed hint of an imported product is still a changed sheet', () => {
    const changed = structuredClone({ ...us, adoptProductIds: ['us-1'] });
    changed.categories[0]!.products[0]!.hint = 'другая подсказка для промпта';
    const batches = planUsBatches(
      changed,
      snapshotFromInput(inventoryWithImportedUsProduct()),
      OTHERS
    );
    expect(changedUsBatches(manifest, batches)).toEqual(['batch-015']);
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
