// @vitest-environment node
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeName, type PlannedBatch } from '../emoji-batches';
import { main } from '../emoji-refresh-batches';
import { entryOf, type ManifestEntry } from './emoji-us-batches';
import {
  legacyLabelsOf,
  mergeRefreshManifest,
  nextRefreshRegistry,
  parseRefreshRegistry,
  planRefreshBatches,
  refreshProductsOf,
  staleRefreshFiles,
  type RefreshCandidate,
  type RefreshProduct,
  type RefreshRegistry,
} from './emoji-refresh-batches';

// AGE-1465 #30: a refresh ID follows its batch content. These tests prove it on the committed plan:
// add, remove, reorder, a prompt or identity change, a repeated rebuild, a return to an old content,
// and the exhausted range. Nothing here touches the database, UploadThing or the generator.

const DOCS = fileURLToPath(new URL('../../docs/emoji-batches/', import.meta.url));
const readJson = (name: string) => JSON.parse(readFileSync(`${DOCS}${name}`, 'utf8')) as unknown;

const manifest = readJson('manifest.json') as ManifestEntry[];
const labels = legacyLabelsOf(manifest);
const SNAPSHOT = readJson('catalog-snapshot-2026-11-25.json');
const BASE: RefreshProduct[] = refreshProductsOf(SNAPSHOT).map((p, i) => ({ ...p, id: `p-${i}` }));
const isText = (p: RefreshProduct) => labels.textNames.has(normalizeName(p.name));
const firstUniversal = BASE.findIndex((p) => !isText(p));

type Options = { hints?: Map<string, string>; issued?: string[]; previous?: ManifestEntry[] };
function plan(products: RefreshProduct[], options: Options = {}): PlannedBatch[] {
  return planRefreshBatches(products, {
    ...labels,
    ...(options.hints && { hints: options.hints }),
    reserved: [],
    previous: options.previous,
    issued: options.issued,
  });
}
const idsOf = (batches: PlannedBatch[]) => batches.map((batch) => batch.id);
const entriesOf = (batches: PlannedBatch[]): ManifestEntry[] => batches.map(entryOf);
const issuedOf = (registry: RefreshRegistry) => registry.issued.map((entry) => entry.batch);
const idOfProduct = (batches: PlannedBatch[], productId: string) =>
  batches.find((batch) =>
    (batch.items as RefreshCandidate[]).some((item) => item.productId === productId)
  )!.id;

// The registry after each step: every ID ever issued stays in it.
function step(
  products: RefreshProduct[],
  previous: PlannedBatch[] | undefined,
  registry: RefreshRegistry
) {
  const batches = plan(products, {
    previous: previous && entriesOf(previous),
    issued: issuedOf(registry),
  });
  return { batches, registry: nextRefreshRegistry(registry, batches) };
}

const EMPTY: RefreshRegistry = { schema_version: 1, issued: [] };
const first = step(BASE, undefined, EMPTY);

describe('refresh IDs follow the batch content (AGE-1465 #30)', () => {
  it('starts from batch-101 and text-101, as before, when nothing was issued yet', () => {
    expect(idsOf(first.batches)[0]).toBe('batch-101');
    expect(idsOf(first.batches)).toContain('text-101');
    expect(idsOf(first.batches)).toHaveLength(39);
  });

  it('a repeated rebuild of the same input keeps every ID and every cell', () => {
    const again = step(BASE, first.batches, first.registry);
    expect(idsOf(again.batches)).toEqual(idsOf(first.batches));
    expect(again.batches).toEqual(first.batches);
    expect(again.registry).toEqual(first.registry);
  });

  it('an added product changes only the batch it lands in: that batch gets a new ID, the others keep theirs', () => {
    const added: RefreshProduct = {
      id: 'p-new',
      category: 'Напитки',
      name: 'Новый товар',
      nameEn: 'New item',
    };
    const next = step([...BASE, added], first.batches, first.registry);
    const before = idsOf(first.batches);
    const after = idsOf(next.batches);
    // The last text-free batch is the only one that grew; every batch before it is unchanged.
    const last = before.filter((id) => id.startsWith('batch-')).at(-1)!;
    expect(after.filter((id) => !before.includes(id))).toEqual(['batch-136']);
    expect(after).not.toContain(last);
    expect(after.filter((id) => id !== 'batch-136')).toEqual(before.filter((id) => id !== last));
  });

  it('a removed product shifts the batches behind it: they take new IDs, and no retired number comes back', () => {
    const removed = BASE.filter((_, i) => i !== firstUniversal);
    const next = step(removed, first.batches, first.registry);
    const before = idsOf(first.batches);
    const after = idsOf(next.batches);
    // Text batches did not change, so they keep their IDs.
    expect(after.filter((id) => id.startsWith('text-'))).toEqual(
      before.filter((id) => id.startsWith('text-'))
    );
    // Every text-free batch shifted and is new; none of them reuses a number of the first plan.
    const newUniversal = after.filter((id) => id.startsWith('batch-'));
    expect(newUniversal.every((id) => !before.includes(id))).toBe(true);
    expect(new Set(newUniversal).size).toBe(newUniversal.length);
    expect(newUniversal.every((id) => Number(id.slice(-3)) > 135)).toBe(true);
  });

  it('a swap of two products inside one batch changes that batch only', () => {
    // The first two text-free products sit in the first text-free batch.
    const [a, b] = BASE.flatMap((_, i) => (isText(BASE[i]!) ? [] : [i])).slice(0, 2) as [
      number,
      number,
    ];
    const swapped = [...BASE];
    [swapped[a], swapped[b]] = [swapped[b]!, swapped[a]!];
    const next = step(swapped, first.batches, first.registry);
    const before = idsOf(first.batches);
    const after = idsOf(next.batches);
    expect(after.filter((id) => !before.includes(id))).toHaveLength(1);
    expect(after.filter((id) => before.includes(id))).toHaveLength(before.length - 1);
  });

  it('a changed prompt hint changes the batch of that product', () => {
    const target = BASE[firstUniversal]!;
    const hints = new Map(labels.hints);
    hints.set(normalizeName(target.name), 'другая подсказка для промпта');
    const batches = plan(BASE, {
      hints,
      previous: entriesOf(first.batches),
      issued: issuedOf(first.registry),
    });
    const before = idsOf(first.batches);
    expect(before).not.toContain(idOfProduct(batches, target.id!));
    expect(idsOf(batches).filter((id) => !before.includes(id))).toHaveLength(1);
  });

  it('a changed product identity (its id) changes the batch of that product', () => {
    const products = BASE.map((p, i) => (i === firstUniversal ? { ...p, id: 'p-moved' } : p));
    const next = step(products, first.batches, first.registry);
    expect(idsOf(first.batches)).not.toContain(idOfProduct(next.batches, 'p-moved'));
  });

  it('returning to an earlier content gives a NEW ID, never the retired number (A → B → A)', () => {
    const removed = BASE.filter((_, i) => i !== firstUniversal);
    const b = step(removed, first.batches, first.registry);
    const a = step(BASE, b.batches, b.registry);
    const original = idOfProduct(first.batches, BASE[firstUniversal]!.id!);
    const restored = idOfProduct(a.batches, BASE[firstUniversal]!.id!);
    expect(restored).not.toBe(original);
    expect(issuedOf(b.registry)).not.toContain(restored);
    // The registry keeps every ID it ever issued.
    expect(issuedOf(a.registry)).toEqual(
      expect.arrayContaining([...issuedOf(first.registry), ...issuedOf(b.registry)])
    );
  });

  it('an exhausted range fails closed: a changed batch is refused, and no number wraps around', () => {
    const everyBatchNumber = Array.from(
      { length: 899 },
      (_, i) => `batch-${String(101 + i).padStart(3, '0')}`
    );
    const removed = BASE.filter((_, i) => i !== firstUniversal);
    expect(() =>
      plan(removed, { previous: entriesOf(first.batches), issued: everyBatchNumber })
    ).toThrow(/no issued ID is reused/);
    // Unchanged content still keeps its ID with the range full: nothing is allocated.
    const kept = plan(BASE, { previous: entriesOf(first.batches), issued: everyBatchNumber });
    expect(idsOf(kept)).toEqual(idsOf(first.batches));
  });
});

describe('the registry (refresh-ids.json)', () => {
  it('keeps a retired ID and adds the new one with its fingerprint', () => {
    const removed = BASE.filter((_, i) => i !== firstUniversal);
    const next = step(removed, first.batches, first.registry);
    const ids = issuedOf(next.registry);
    for (const id of idsOf(first.batches)) expect(ids).toContain(id);
    for (const id of idsOf(next.batches)) expect(ids).toContain(id);
    expect(next.registry.issued.every((entry) => /^[0-9a-f]{64}$/.test(entry.fingerprint))).toBe(
      true
    );
  });

  it('reads a registry that it wrote, and fails closed on anything else', () => {
    expect(parseRefreshRegistry(JSON.parse(JSON.stringify(first.registry)))).toEqual(
      first.registry
    );
    const bad: unknown[] = [
      { schema_version: 2, issued: [] },
      {
        schema_version: 1,
        issued: [
          { batch: 'batch-101', fingerprint: 'a' },
          { batch: 'batch-101', fingerprint: 'a' },
        ],
      },
      { schema_version: 1, issued: [{ batch: 'batch-1000', fingerprint: 'a' }] },
      { schema_version: 1, issued: [{ batch: 'batch-014', fingerprint: 'a' }] },
      { schema_version: 1, issued: 'batch-101' },
    ];
    for (const raw of bad) expect(() => parseRefreshRegistry(raw)).toThrow();
  });

  it('a retired batch is not in the merged manifest, and its sheet file is listed as stale', () => {
    const removed = BASE.filter((_, i) => i !== firstUniversal);
    const next = step(removed, first.batches, first.registry);
    const merged = mergeRefreshManifest(manifest, next.batches);
    const retired = idsOf(first.batches).filter((id) => !idsOf(next.batches).includes(id));
    expect(retired.length).toBeGreaterThan(0);
    for (const id of retired) expect(merged.map((e) => e.batch)).not.toContain(id);
    const files = [
      ...retired.map((id) => `${id}.md`),
      ...idsOf(next.batches).map((id) => `${id}.md`),
    ];
    expect(staleRefreshFiles(files, next.batches)).toEqual(retired.map((id) => `${id}.md`));
  });

  it('no cell reference of a retired batch comes back, so no stored picture URL is read for a new cell', () => {
    // The importer keys every library record by `batch#cell` and reuses a stored URL only under that key.
    const removed = BASE.filter((_, i) => i !== firstUniversal);
    const next = step(removed, first.batches, first.registry);
    const retired = idsOf(first.batches).filter((id) => !idsOf(next.batches).includes(id));
    const refsOf = (batches: PlannedBatch[]) =>
      batches.flatMap((batch) => batch.items.map((_, i) => `${batch.id}#${i + 1}`));
    const retiredRefs = refsOf(first.batches.filter((batch) => retired.includes(batch.id)));
    expect(retiredRefs.length).toBeGreaterThan(0);
    expect(refsOf(next.batches).filter((ref) => retiredRefs.includes(ref))).toEqual([]);
  });
});

describe('scripts/emoji-refresh-batches.ts end to end', () => {
  const dirs: string[] = [];
  // The writing path runs only under the staged wrapper (AGE-1465 #11): the test plays the wrapper.
  beforeEach(() => {
    vi.stubEnv('EMOJI_REBUILD_STAGE', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A copy of the committed folder: the planner reads it, the CLI writes into it, the repo is not touched.
  function workdir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'refresh-ids-'));
    dirs.push(dir);
    copyFileSync(`${DOCS}candidates-us.json`, join(dir, 'candidates-us.json'));
    copyFileSync(`${DOCS}manifest.json`, join(dir, 'manifest.json'));
    copyFileSync(`${DOCS}refresh-ids.json`, join(dir, 'refresh-ids.json'));
    return dir;
  }
  const snapshotFile = (dir: string, products: unknown) => {
    const file = join(dir, 'snapshot.json');
    writeFileSync(file, JSON.stringify(products));
    return file;
  };
  const batchFiles = (dir: string) => readdirSync(join(dir, 'batches')).sort();
  const readOut = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8');

  it('a repeated rebuild writes identical bytes, and the first run reproduces the committed manifest', async () => {
    const dir = workdir();
    const snapshot = snapshotFile(dir, SNAPSHOT);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await main(['--dir', dir, '--snapshot', snapshot])).toBe(0);
    const once = {
      manifest: readOut(dir, 'manifest.json'),
      registry: readOut(dir, 'refresh-ids.json'),
      files: batchFiles(dir),
    };
    expect(once.manifest).toBe(readFileSync(`${DOCS}manifest.json`, 'utf8'));
    expect(once.registry).toBeDefined();
    expect(await main(['--dir', dir, '--snapshot', snapshot])).toBe(0);
    expect(readOut(dir, 'manifest.json')).toBe(once.manifest);
    expect(readOut(dir, 'refresh-ids.json')).toBe(once.registry);
    expect(batchFiles(dir)).toEqual(once.files);
  });

  it('after a removal the new batches get new IDs, the retired sheet files are gone, and the registry keeps them', async () => {
    const dir = workdir();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await main(['--dir', dir, '--snapshot', snapshotFile(dir, SNAPSHOT)]);
    const before = JSON.parse(readOut(dir, 'refresh-ids.json')) as RefreshRegistry;
    const removed = {
      ...(SNAPSHOT as {
        categories: { name: string; products: { name: string; nameEn: string }[] }[];
      }),
      categories: (
        SNAPSHOT as { categories: { name: string; products: { name: string; nameEn: string }[] }[] }
      ).categories.map((category) => ({
        ...category,
        products: category.products.filter(
          (p) => normalizeName(p.name) !== normalizeName(BASE[firstUniversal]!.name)
        ),
      })),
    };
    await main(['--dir', dir, '--snapshot', snapshotFile(dir, removed)]);
    const after = JSON.parse(readOut(dir, 'refresh-ids.json')) as RefreshRegistry;
    const manifestNow = JSON.parse(readOut(dir, 'manifest.json')) as ManifestEntry[];
    const ids = manifestNow.map((e) => e.batch);
    for (const entry of before.issued)
      expect(after.issued.map((e) => e.batch)).toContain(entry.batch);
    const retired = before.issued.map((e) => e.batch).filter((id) => !ids.includes(id));
    expect(retired.length).toBeGreaterThan(0);
    expect(batchFiles(dir).filter((name) => retired.includes(name.replace(/\.md$/, '')))).toEqual(
      []
    );
  });
});
