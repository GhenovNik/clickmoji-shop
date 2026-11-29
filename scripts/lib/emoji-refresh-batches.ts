import { chunk, normalizeName, type Candidate, type PlannedBatch } from '../emoji-batches';
import { entryOf, mergeManifest, UsPlanError, type ManifestEntry } from './emoji-us-batches';

// Pure planning for the picture refresh of the common catalogue (AGE-1465). No file system, no
// network, no database: scripts/emoji-refresh-batches.ts does the I/O.
//
// Every existing global product gets exactly one `update-image` cell, in the order of the source.
// Products whose legacy picture carries a label (text: true in the historical manifest) go to
// text batches (Russian and English); every other product goes to a text-free batch. The IDs start
// at REFRESH_FIRST_NUMBER, so they never overlap the original plan (batch-001…014, text-001…009)
// or the US expansion (batch-015, batch-016, text-010).

export const REFRESH_BATCH_SIZE = 9;
export const REFRESH_FIRST_NUMBER = 101;

// One existing product from a dated snapshot (no id) or a fresh inventory export (with id).
// Variants are not targets: a variant has its own picture slot and is not part of this plan.
export type RefreshProduct = { id?: string; category: string; name: string; nameEn: string };

export type RefreshCandidate = Candidate & { productId?: string };

export type RefreshOptions = {
  // Normalized names of products whose picture carries a label (Russian and English text batch).
  textNames: ReadonlySet<string>;
  // Normalized name → description used in the prompt.
  hints: ReadonlyMap<string, string>;
  // Names of new products (the US expansion). A refresh target must never be one of them.
  reserved: readonly string[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UsPlanError(`${label} must be a non-empty string`);
  }
  return value;
}

/**
 * Reads the products of a dated snapshot ({ categories: [{ name, products: [{ name, nameEn }] }] })
 * or of a fresh inventory export (clickmoji-catalog-inventory, version 1). Variants are ignored.
 */
export function refreshProductsOf(raw: unknown): RefreshProduct[] {
  if (!isObject(raw)) throw new UsPlanError('source must be a JSON object');
  const inventory = raw.format === 'clickmoji-catalog-inventory';
  if (inventory && raw.version !== 1) throw new UsPlanError('unsupported inventory version');
  if (!Array.isArray(raw.categories)) throw new UsPlanError('source has no categories array');

  const products: RefreshProduct[] = [];
  for (const category of raw.categories) {
    if (!isObject(category) || !Array.isArray(category.products)) {
      throw new UsPlanError('source category is malformed');
    }
    const categoryName = requireString(category.name, 'category name');
    for (const product of category.products) {
      if (!isObject(product)) throw new UsPlanError('source product is malformed');
      products.push({
        ...(inventory && { id: requireString(product.id, 'inventory product id') }),
        category: categoryName,
        name: requireString(product.name, 'product name'),
        nameEn: requireString(product.nameEn, 'product nameEn'),
      });
    }
  }
  return products;
}

export function refreshIdNumber(id: string): number | null {
  const match = /^(?:batch|text)-(\d{3})$/.exec(id);
  return match ? Number(match[1]) : null;
}

export function isRefreshId(id: string): boolean {
  const number = refreshIdNumber(id);
  return number !== null && number >= REFRESH_FIRST_NUMBER;
}

/**
 * Plans one `update-image` cell per product. Fails closed on: a product name or English name that
 * repeats another product's (the import links by name, so a repeat would be ambiguous), and a name
 * that is a new product of the US expansion.
 */
export function planRefreshBatches(
  products: RefreshProduct[],
  options: RefreshOptions
): PlannedBatch[] {
  // Each product claims its normalized names; a name claimed by another product fails the plan.
  // A product's own Russian and English names may coincide, and that is not a repeat.
  const owners = new Map<string, string>();
  const reserved = new Set(options.reserved.map(normalizeName));
  for (const product of products) {
    const keys = new Set([normalizeName(product.name), normalizeName(product.nameEn)]);
    for (const name of [product.name, product.nameEn]) {
      if (reserved.has(normalizeName(name))) {
        throw new UsPlanError(`"${name}" is a new US product, not a refresh target`);
      }
    }
    for (const key of keys) {
      const owner = owners.get(key);
      if (owner !== undefined) {
        throw new UsPlanError(`"${product.name}" repeats the name of "${owner}"`);
      }
      owners.set(key, product.name);
    }
  }

  const candidates: RefreshCandidate[] = products.map((product) => {
    const key = normalizeName(product.name);
    const hint = options.hints.get(key);
    const text = options.textNames.has(key);
    return {
      category: product.category,
      name: product.name,
      nameEn: product.nameEn,
      action: 'update-image',
      ...(hint !== undefined && { hint }),
      ...(text && { text: true }),
      ...(product.id !== undefined && { productId: product.id }),
    };
  });

  const universal = chunk(
    candidates.filter((item) => !item.text),
    REFRESH_BATCH_SIZE
  );
  const text = chunk(
    candidates.filter((item) => item.text),
    REFRESH_BATCH_SIZE
  );
  const idAt = (prefix: 'batch' | 'text', index: number) =>
    `${prefix}-${String(REFRESH_FIRST_NUMBER + index).padStart(3, '0')}`;
  return [
    ...universal.map((items, i): PlannedBatch => ({
      id: idAt('batch', i),
      kind: 'universal',
      items,
    })),
    ...text.map((items, i): PlannedBatch => ({ id: idAt('text', i), kind: 'text', items })),
  ];
}

/** The labelled products and the prompt descriptions of the historical manifest (IDs below the refresh range). */
export function legacyLabelsOf(
  entries: ManifestEntry[]
): Pick<RefreshOptions, 'textNames' | 'hints'> {
  const textNames = new Set<string>();
  const hints = new Map<string, string>();
  for (const entry of entries) {
    if (isRefreshId(entry.batch)) continue;
    for (const cell of entry.cells) {
      const key = normalizeName(cell.name);
      if (cell.text) textNames.add(key);
      if (cell.hint !== undefined && !hints.has(key)) hints.set(key, cell.hint);
    }
  }
  return { textNames, hints };
}

/** Replaces the refresh entries of the manifest and keeps every other entry as it is. */
export function mergeRefreshManifest(
  existing: ManifestEntry[],
  planned: PlannedBatch[]
): ManifestEntry[] {
  const entries = planned.map(entryOf);
  const ledger = [
    ...existing.map((entry) => entry.batch).filter(isRefreshId),
    ...entries.map((entry) => entry.batch),
  ];
  return mergeManifest(existing, entries, ledger);
}

/** The refresh batch files of `names` that the plan no longer produces (a shorter snapshot). */
export function staleRefreshFiles(names: string[], planned: PlannedBatch[]): string[] {
  const keep = new Set(planned.map((batch) => `${batch.id}.md`));
  return names.filter((name) => {
    const match = /^((?:batch|text)-\d{3})\.md$/.exec(name);
    return match !== null && isRefreshId(match[1]!) && !keep.has(name);
  });
}
