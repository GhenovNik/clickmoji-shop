import { readFileSync } from 'node:fs';
import {
  batchMarkdown,
  chunk,
  collectCandidates,
  normalizeName,
  type Candidate,
  type PlannedBatch,
} from '../emoji-batches';

// Pure planning for the US expansion (AGE-1465). No file system, no network, no database here:
// scripts/emoji-us-batches.ts does the I/O. Batch IDs come from the ledger in candidates-us.json,
// so a rebuild from a fresh inventory rewrites the same IDs with the same cell order.

export const US_BATCH_SIZE = 9;

// The IDs written by scripts/emoji-batches.ts end at batch-014 and text-009. The ledger starts
// above them, so a rebuild can never overwrite a batch of the original plan.
const LEGACY_MAX = { batch: 14, text: 9 } as const;
// The picture refresh (scripts/lib/emoji-refresh-batches.ts) starts here. The US ledger must stay
// below it, so the two plans can never claim the same ID.
export const REFRESH_FIRST_NUMBER = 101;

export class UsPlanError extends Error {}

/**
 * Reads a JSON input. A failure names the path and a short reason only: a JSON parser error can echo
 * the text around the fault, and that text is never printed.
 */
export function readJsonFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new UsPlanError(
      `${path}: cannot be read (${typeof code === 'string' ? code : 'I/O error'})`
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UsPlanError(`${path}: not valid JSON`);
  }
}

function numberOfId(id: string): number | null {
  const match = /^(?:batch|text)-(\d{3})$/.exec(id);
  return match ? Number(match[1]) : null;
}

/**
 * Fails when an entry the ledger does not own sits in the US number range (the historical
 * generator grew into it). Such an entry would be replaced or duplicated by the US plan.
 */
export function assertUsRangeFree(existing: ManifestEntry[], ledger: string[]): void {
  for (const entry of existing) {
    if (ledger.includes(entry.batch)) continue;
    const number = numberOfId(entry.batch);
    const isText = entry.batch.startsWith('text-');
    const first = (isText ? LEGACY_MAX.text : LEGACY_MAX.batch) + 1;
    if (number !== null && number >= first && number < REFRESH_FIRST_NUMBER) {
      throw new UsPlanError(
        `${entry.batch} in manifest.json is not in the US ledger but sits in its number range; the historical plan has grown into it`
      );
    }
  }
}

export type Snapshot = {
  categories: { name: string; products: { name: string; nameEn: string }[] }[];
};

export type UsCandidatesFile = {
  note?: string;
  batches: { universal: string[]; text: string[] };
  redo: Omit<Candidate, 'action'>[];
  categories: { category: string; products: Omit<Candidate, 'action' | 'category'>[] }[];
  knownSynonyms?: [string, string][];
};

export type ManifestEntry = {
  batch: string;
  kind: 'universal' | 'text';
  file: string;
  fileEn?: string;
  // Cells of the picture refresh carry `refresh: true`: the importer treats only those as updates
  // of an existing product's Russian picture, and never reuses a stored URL of another product.
  cells: (Candidate & { cell: number; refresh?: true })[];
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

function requireIds(value: unknown, pattern: RegExp, label: string): string[] {
  if (!Array.isArray(value)) throw new UsPlanError(`${label} must be an array`);
  const ids = value.map((id) => requireString(id, `${label} item`));
  for (const id of ids) {
    if (!pattern.test(id)) throw new UsPlanError(`${label}: invalid batch id "${id}"`);
  }
  if (new Set(ids).size !== ids.length) throw new UsPlanError(`${label}: duplicate batch id`);
  return ids;
}

/** Validates candidates-us.json. Anything unexpected fails closed with a message. */
export function parseUsCandidates(raw: unknown): UsCandidatesFile {
  if (!isObject(raw)) throw new UsPlanError('candidates-us.json must be an object');
  if (!isObject(raw.batches)) throw new UsPlanError('batches ledger is missing');
  const universal = requireIds(raw.batches.universal, /^batch-\d{3}$/, 'batches.universal');
  const text = requireIds(raw.batches.text, /^text-\d{3}$/, 'batches.text');
  // The US expansion only creates products. A picture update of an existing product is planned by
  // scripts/emoji-refresh-batches.ts, so a redo list here would plan the same product twice.
  if (!Array.isArray(raw.redo)) throw new UsPlanError('redo must be an array');
  if (raw.redo.length > 0) {
    throw new UsPlanError(
      'redo must be empty: the US expansion only creates products; picture updates belong to scripts/emoji-refresh-batches.ts'
    );
  }
  if (!Array.isArray(raw.categories)) throw new UsPlanError('categories must be an array');

  const categories = raw.categories.map((group, index) => {
    if (!isObject(group)) throw new UsPlanError(`categories[${index}] must be an object`);
    if (!Array.isArray(group.products))
      throw new UsPlanError(`categories[${index}].products must be an array`);
    return {
      category: requireString(group.category, `categories[${index}].category`),
      products: group.products.map((product, p) => {
        if (!isObject(product)) throw new UsPlanError(`products[${index}.${p}] must be an object`);
        if (product.text !== undefined && typeof product.text !== 'boolean') {
          throw new UsPlanError(`${product.name}: text must be a boolean`);
        }
        if (product.hint !== undefined && typeof product.hint !== 'string') {
          throw new UsPlanError(`${product.name}: hint must be a string`);
        }
        return {
          name: requireString(product.name, `products[${index}.${p}].name`),
          nameEn: requireString(product.nameEn, `products[${index}.${p}].nameEn`),
          ...(product.hint !== undefined && { hint: product.hint as string }),
          ...(product.text !== undefined && { text: product.text as boolean }),
        };
      }),
    };
  });

  let knownSynonyms: [string, string][] | undefined;
  if (raw.knownSynonyms !== undefined) {
    if (!Array.isArray(raw.knownSynonyms)) throw new UsPlanError('knownSynonyms must be an array');
    knownSynonyms = raw.knownSynonyms.map((pair, i) => {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new UsPlanError(`knownSynonyms[${i}] must be a pair`);
      }
      return [requireString(pair[0], 'synonym'), requireString(pair[1], 'synonym')];
    });
  }

  return {
    ...(typeof raw.note === 'string' && { note: raw.note }),
    batches: { universal, text },
    redo: raw.redo as UsCandidatesFile['redo'],
    categories,
    ...(knownSynonyms && { knownSynonyms }),
  };
}

type InventoryLike = {
  format: 'clickmoji-catalog-inventory';
  version: 1;
  categories: {
    name: string;
    products: { name: string; nameEn: string; variants?: { name: string; nameEn: string }[] }[];
  }[];
};

/**
 * Accepts either the curator's dated snapshot ({ categories: [{ name, products: [{ name, nameEn }] }] })
 * or a fresh inventory export from scripts/catalog-inventory.ts. Variants count as existing names.
 */
export function snapshotFromInput(raw: unknown): Snapshot {
  if (!isObject(raw)) throw new UsPlanError('snapshot must be a JSON object');
  if (raw.format === 'clickmoji-catalog-inventory') {
    if (raw.version !== 1) throw new UsPlanError('unsupported inventory version');
    const inventory = raw as unknown as InventoryLike;
    if (!Array.isArray(inventory.categories)) throw new UsPlanError('inventory has no categories');
    // Version 1 always writes `products` and every product's `variants`, an empty array included.
    // A missing or malformed array would silently drop names from the dedupe base, so it fails.
    return {
      categories: inventory.categories.map((category) => {
        if (!isObject(category) || !Array.isArray(category.products)) {
          throw new UsPlanError('inventory category is malformed (products must be an array)');
        }
        const products = category.products.flatMap((product) => {
          if (!isObject(product)) throw new UsPlanError('inventory product is malformed');
          if (!Array.isArray(product.variants)) {
            throw new UsPlanError(
              `inventory product "${String(product.name)}" is malformed (variants must be an array)`
            );
          }
          return [product, ...product.variants];
        });
        return {
          name: requireString(category.name, 'inventory category name'),
          products: products.map((product) => {
            if (!isObject(product)) throw new UsPlanError('inventory variant is malformed');
            return {
              name: requireString(product.name, 'inventory product name'),
              nameEn: requireString(product.nameEn, 'inventory product nameEn'),
            };
          }),
        };
      }),
    };
  }
  if (!Array.isArray(raw.categories)) throw new UsPlanError('snapshot has no categories array');
  return {
    categories: raw.categories.map((category) => {
      if (!isObject(category) || !Array.isArray(category.products)) {
        throw new UsPlanError('snapshot category is malformed');
      }
      return {
        name: requireString(category.name, 'snapshot category name'),
        products: category.products.map((product) => {
          if (!isObject(product)) throw new UsPlanError('snapshot product is malformed');
          return {
            name: requireString(product.name, 'snapshot product name'),
            nameEn: requireString(product.nameEn, 'snapshot product nameEn'),
          };
        }),
      };
    }),
  };
}

/** Every normalized name and English name that the snapshot already holds. */
function catalogKeys(snapshot: Snapshot): Set<string> {
  return new Set(
    snapshot.categories.flatMap((category) =>
      category.products.flatMap((product) => [
        normalizeName(product.name),
        normalizeName(product.nameEn),
      ])
    )
  );
}

function assertLedgerIds(file: UsCandidatesFile) {
  for (const id of file.batches.universal) {
    const number = numberOfId(id) ?? 0;
    if (number <= LEGACY_MAX.batch) {
      throw new UsPlanError(
        `${id} is inside the original plan (batch-001…batch-014); use batch-015 or later`
      );
    }
    if (number >= REFRESH_FIRST_NUMBER) {
      throw new UsPlanError(
        `${id} is inside the picture refresh range (batch-${REFRESH_FIRST_NUMBER} and up); use batch-015…batch-100`
      );
    }
  }
  for (const id of file.batches.text) {
    const number = numberOfId(id) ?? 0;
    if (number <= LEGACY_MAX.text) {
      throw new UsPlanError(
        `${id} is inside the original plan (text-001…text-009); use text-010 or later`
      );
    }
    if (number >= REFRESH_FIRST_NUMBER) {
      throw new UsPlanError(
        `${id} is inside the picture refresh range (text-${REFRESH_FIRST_NUMBER} and up); use text-010…text-100`
      );
    }
  }
}

export type OtherSource = { source: string; names: string[] };

/**
 * Plans the batches. Fails closed on: an unknown category, a create that already exists (name or
 * English name), an update that is missing, a duplicate, a name held by another plan (candidates.json,
 * queue-candidates.json), a known synonym of a catalog product, and a batch count that does not match
 * the ID ledger exactly.
 */
export function planUsBatches(
  file: UsCandidatesFile,
  snapshot: Snapshot,
  others: OtherSource[] = []
): PlannedBatch[] {
  assertLedgerIds(file);

  // collectCandidates enforces: known categories, unique names, create => absent, update => present.
  // Its plain Error is rethrown as UsPlanError, so the CLI prints the planner's reason.
  let candidates: Candidate[];
  try {
    candidates = collectCandidates(
      { redo: file.redo, categories: file.categories } as Parameters<typeof collectCandidates>[0],
      snapshot
    );
  } catch (error) {
    throw new UsPlanError(error instanceof Error ? error.message : 'candidates are invalid');
  }

  // A known synonym pair must not reach the catalogue or another plan under either spelling: both
  // normalized names of every planned create are checked, against the snapshot and the other plans.
  const catalog = catalogKeys(snapshot);
  const taken = new Set([...catalog, ...others.flatMap((other) => other.names.map(normalizeName))]);
  const planned = new Set(
    candidates.flatMap((item) => [normalizeName(item.name), normalizeName(item.nameEn)])
  );
  for (const [a, b] of file.knownSynonyms ?? []) {
    const na = normalizeName(a);
    const nb = normalizeName(b);
    if ((planned.has(na) && taken.has(nb)) || (planned.has(nb) && taken.has(na))) {
      throw new UsPlanError(
        `"${a}" is a known synonym of "${b}" that the catalog or another plan already has`
      );
    }
  }

  const keyOwner = new Map<string, string>();
  for (const item of candidates) {
    for (const key of [normalizeName(item.name), normalizeName(item.nameEn)]) {
      const owner = keyOwner.get(key);
      if (owner && owner !== item.name)
        throw new UsPlanError(`"${item.name}" repeats the name of "${owner}"`);
      keyOwner.set(key, item.name);
    }
  }
  for (const other of others) {
    const held = new Set(other.names.map(normalizeName));
    for (const item of candidates) {
      if (held.has(normalizeName(item.name)) || held.has(normalizeName(item.nameEn))) {
        throw new UsPlanError(`"${item.name}" is already planned in ${other.source}`);
      }
    }
  }

  const universal = chunk(
    candidates.filter((item) => !item.text),
    US_BATCH_SIZE
  );
  const text = chunk(
    candidates.filter((item) => item.text),
    US_BATCH_SIZE
  );
  if (universal.length !== file.batches.universal.length) {
    throw new UsPlanError(
      `${universal.length} universal batches are needed, the ledger has ${file.batches.universal.length} IDs`
    );
  }
  if (text.length !== file.batches.text.length) {
    throw new UsPlanError(
      `${text.length} text batches are needed, the ledger has ${file.batches.text.length} IDs`
    );
  }
  return [
    ...universal.map((items, i): PlannedBatch => ({
      id: file.batches.universal[i]!,
      kind: 'universal',
      items,
    })),
    ...text.map((items, i): PlannedBatch => ({ id: file.batches.text[i]!, kind: 'text', items })),
  ];
}

export function entryOf(batch: PlannedBatch): ManifestEntry {
  const isText = batch.kind === 'text';
  return {
    batch: batch.id,
    kind: batch.kind,
    file: `${batch.id}.png`,
    ...(isText && { fileEn: `${batch.id}-en.png` }),
    cells: batch.items.map((item, i) => ({ cell: i + 1, ...item })),
  };
}

/** Replaces the ledger's entries in place and appends new ones; every other entry stays as it is. */
export function mergeManifest(
  existing: ManifestEntry[],
  entries: ManifestEntry[],
  ledger: string[]
): ManifestEntry[] {
  const planned = new Map(entries.map((entry) => [entry.batch, entry]));
  for (const entry of existing) {
    if (!ledger.includes(entry.batch) && planned.has(entry.batch)) {
      throw new UsPlanError(`${entry.batch} is already held by another plan in manifest.json`);
    }
  }
  const result: ManifestEntry[] = [];
  const replaced = new Set<string>();
  for (const entry of existing) {
    if (!ledger.includes(entry.batch)) {
      result.push(entry);
      continue;
    }
    // A ledger ID listed twice would otherwise receive its replacement twice.
    if (replaced.has(entry.batch)) {
      throw new UsPlanError(`manifest.json lists ${entry.batch} more than once`);
    }
    replaced.add(entry.batch);
    const next = planned.get(entry.batch);
    if (next) result.push(next);
  }
  for (const entry of entries) {
    if (!replaced.has(entry.batch)) result.push(entry);
  }
  return result;
}

export async function renderBatchMarkdown(
  batch: PlannedBatch,
  formatMarkdown: (source: string) => Promise<string> | string = (source) => source
): Promise<string> {
  return formatMarkdown(batchMarkdown(batch));
}

export function describePlan(batches: PlannedBatch[]): string[] {
  return batches.map((batch) => {
    const names = batch.items.map((item) => item.name).join(', ');
    return `${batch.id} (${batch.kind}, ${batch.items.length} cells): ${names}`;
  });
}
