// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeName } from '../emoji-batches';
import {
  legacyLabelsOf,
  planRefreshBatches,
  refreshProductsOf,
  type RefreshCandidate,
} from './emoji-refresh-batches';
import {
  parseUsCandidates,
  planUsBatches,
  snapshotFromInput,
  UsPlanError,
  type ManifestEntry,
  type OtherSource,
  type UsCandidate,
  type UsCandidatesFile,
} from './emoji-us-batches';

// AGE-1465 #19: a fresh inventory taken after the US import holds some, all or none of the US products.
// Each product must be planned exactly once: an absent US product as a create, an imported one as an
// update bound to its id, and every other product as a refresh target. The refresh never plans a US
// name, and the US plan never plans a product the inventory holds under another identity.

const DOCS = fileURLToPath(new URL('../../docs/emoji-batches/', import.meta.url));
const readJson = (name: string) => JSON.parse(readFileSync(`${DOCS}${name}`, 'utf8')) as unknown;

const us: UsCandidatesFile = parseUsCandidates(readJson('candidates-us.json'));
const snapshot = readJson('catalog-snapshot-2026-11-25.json') as {
  categories: { name: string; products: { name: string; nameEn: string }[] }[];
};
const manifest = readJson('manifest.json') as ManifestEntry[];
const candidatesJson = readJson('candidates.json') as {
  redo: { name: string; nameEn: string }[];
  categories: { products: { name: string; nameEn: string }[] }[];
};
const queue = readJson('queue-candidates.json') as { items: { name: string; nameEn: string }[] };
const OTHERS: OtherSource[] = [
  {
    source: 'candidates.json',
    names: [
      ...candidatesJson.redo,
      ...candidatesJson.categories.flatMap((g) => g.products),
    ].flatMap((p) => [p.name, p.nameEn]),
  },
  {
    source: 'queue-candidates.json',
    names: queue.items.flatMap((item) => [item.name, item.nameEn]),
  },
];

const US_ORDER = us.categories.flatMap((group) =>
  group.products.map((product) => ({ ...product, category: group.category }))
);
const US_NAMES = US_ORDER.flatMap((p) => [p.name, p.nameEn]);
const EXTRA = { id: 'p-extra', name: 'Новый товар каталога', nameEn: 'Catalogue newcomer' };

type InventoryProduct = { id: string; name: string; nameEn: string; variants: unknown[] };

// A fresh inventory: the dated snapshot with ids, the first `imported` US products already created
// (with their own ids), and one product the curator added on its own.
function inventoryOf(imported: number, options: { extra?: boolean } = {}) {
  const categories = snapshot.categories.map((category) => ({
    name: category.name,
    products: category.products.map((product, i): InventoryProduct => ({
      id: `p-${category.name}-${i}`,
      name: product.name,
      nameEn: product.nameEn,
      variants: [],
    })),
  }));
  for (let j = 0; j < imported; j++) {
    const item = US_ORDER[j]!;
    const category = categories.find((c) => c.name === item.category);
    if (!category) throw new Error(`fixture: no category ${item.category}`);
    category.products.push({ id: `us-${j}`, name: item.name, nameEn: item.nameEn, variants: [] });
  }
  if (options.extra !== false) {
    categories[0]!.products.push({ ...EXTRA, variants: [] });
  }
  return { format: 'clickmoji-catalog-inventory', version: 1, categories };
}

// Plans both sides for one inventory, as scripts/emoji-rebuild-all.sh does with --snapshot.
function planBoth(
  inventory: unknown,
  file: UsCandidatesFile = { ...us, adoptProductIds: US_ORDER.map((_, i) => `us-${i}`) }
) {
  const usPlan = planUsBatches(file, snapshotFromInput(inventory), OTHERS);
  const refreshPlan = planRefreshBatches(refreshProductsOf(inventory), {
    ...legacyLabelsOf(manifest),
    reserved: US_NAMES,
  });
  return { usPlan, refreshPlan };
}

const keyOf = (item: { productId?: string; name: string }) =>
  item.productId ?? `create:${normalizeName(item.name)}`;

describe('fresh inventory coverage for the US expansion and the refresh (AGE-1465 #19)', () => {
  it.each([
    ['none of the US products imported', 0],
    ['part of the US products imported', 10],
    ['all US products imported', US_ORDER.length],
  ])('%s: every product is planned exactly once', (_label, imported) => {
    const inventory = inventoryOf(imported);
    const { usPlan, refreshPlan } = planBoth(inventory);
    const usCells = usPlan.flatMap((batch) => batch.items) as UsCandidate[];
    const refreshCells = refreshPlan.flatMap((batch) => batch.items) as RefreshCandidate[];

    // Expected: every inventory product once (by id), and every US product that is still absent once.
    const inventoryIds = inventory.categories.flatMap((c) => c.products.map((p) => p.id));
    const absent = US_ORDER.slice(imported).map((p) => `create:${normalizeName(p.name)}`);
    const planned = [...refreshCells, ...usCells].map(keyOf);
    expect(new Set(planned).size).toBe(planned.length);
    expect([...planned].sort()).toEqual([...inventoryIds, ...absent].sort());

    // The US plan: the imported ones are updates bound to their id, the absent ones are creates.
    const updates = usCells.filter((item) => item.action === 'update-image');
    expect(updates).toHaveLength(imported);
    expect(
      updates.every((item) => item.refresh === true && item.productId?.startsWith('us-'))
    ).toBe(true);
    expect(usCells.filter((item) => item.action === 'create')).toHaveLength(
      US_ORDER.length - imported
    );
    // The refresh never plans a US name, imported or not, and never plans a create.
    expect(refreshCells.every((item) => item.action === 'update-image')).toBe(true);
    expect(
      refreshCells.some((item) => US_NAMES.includes(item.name) || US_NAMES.includes(item.nameEn))
    ).toBe(false);
    // The extra product of the curator is a refresh target, once.
    expect(refreshCells.filter((item) => item.productId === EXTRA.id)).toHaveLength(1);
  });

  it('the refresh target count is the same whatever part of the US products is imported', () => {
    const counts = [0, 10, US_ORDER.length].map(
      (n) => planBoth(inventoryOf(n)).refreshPlan.flatMap((b) => b.items).length
    );
    expect(new Set(counts).size).toBe(1);
    expect(counts[0]).toBe(snapshot.categories.reduce((sum, c) => sum + c.products.length, 0) + 1);
  });

  it('plans an imported US product as an update bound to its id, in its own US batch', () => {
    const { usPlan } = planBoth(inventoryOf(US_ORDER.length));
    const cells = usPlan.flatMap((batch) =>
      (batch.items as UsCandidate[]).map((item) => ({ batch: batch.id, ...item }))
    );
    const cell = cells.find((item) => item.productId === 'us-0')!;
    expect(cell).toMatchObject({ action: 'update-image', refresh: true, name: US_ORDER[0]!.name });
    // The ledger IDs are unchanged: the update stays in the US batch that holds the product.
    expect(['batch-015', 'batch-016', 'text-010']).toContain(cell.batch);
  });
});

describe('an imported US product is matched by exact identity only (AGE-1465 #19)', () => {
  const withProduct = (product: Partial<InventoryProduct> & { category?: string }) => {
    const base = inventoryOf(0, { extra: false });
    const item = US_ORDER[0]!;
    const categories = base.categories.map((category) => ({
      ...category,
      products:
        category.name === (product.category ?? item.category)
          ? [
              ...category.products,
              { id: 'us-x', name: item.name, nameEn: item.nameEn, variants: [], ...product },
            ]
          : category.products,
    }));
    return { ...base, categories };
  };

  it('refuses a same name in another category', () => {
    const other = us.categories.find((g) => g.category !== US_ORDER[0]!.category)!.category;
    expect(() =>
      planUsBatches(us, snapshotFromInput(withProduct({ category: other })), OTHERS)
    ).toThrow(/not the same product/);
  });

  it('refuses a same name with another English name', () => {
    expect(() =>
      planUsBatches(us, snapshotFromInput(withProduct({ nameEn: 'Other English name' })), OTHERS)
    ).toThrow(/not the same product/);
  });

  it('refuses an imported product that carries no id: a dated snapshot cannot prove identity', () => {
    const dated = {
      categories: snapshot.categories.map((category) => ({
        name: category.name,
        products:
          category.name === US_ORDER[0]!.category
            ? [...category.products, { name: US_ORDER[0]!.name, nameEn: US_ORDER[0]!.nameEn }]
            : category.products,
      })),
    };
    expect(() => planUsBatches(us, snapshotFromInput(dated), OTHERS)).toThrow(
      /needs an inventory export with ids/
    );
  });

  it('refuses a US create whose name is a variant name in the inventory (a variant is never a target)', () => {
    const inventory = inventoryOf(0, { extra: false });
    const host = inventory.categories.find((c) => c.name === US_ORDER[0]!.category)!;
    host.products[0]!.variants = [{ name: US_ORDER[0]!.name, nameEn: 'Variant clash' }] as never;
    expect(() => planUsBatches(us, snapshotFromInput(inventory), OTHERS)).toThrow(/variant name/);
  });

  it('refuses a name that matches two catalogue products', () => {
    const inventory = withProduct({});
    const host = inventory.categories.find((c) => c.name === US_ORDER[0]!.category)!;
    host.products.push({
      id: 'us-y',
      name: US_ORDER[0]!.name,
      nameEn: US_ORDER[0]!.nameEn,
      variants: [],
    });
    expect(() => planUsBatches(us, snapshotFromInput(inventory), OTHERS)).toThrow(
      /more than one name/
    );
  });
});
