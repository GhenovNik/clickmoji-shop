import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  batchMarkdown,
  chunk,
  englishFollowUpPrompt,
  HISTORICAL_LAST,
  normalizeName,
  textPrompt,
  universalPrompt,
  type Candidate,
  type PlannedBatch,
} from '../emoji-batches';

// Pure planning for the US expansion (AGE-1465). No file system, no network, no database here:
// scripts/emoji-us-batches.ts does the I/O. Batch IDs come from the ledger in candidates-us.json,
// so a rebuild from a fresh inventory rewrites the same IDs with the same cell order.

export const US_BATCH_SIZE = 9;

// The IDs written by scripts/emoji-batches.ts end at batch-014 and text-009. The ledger starts
// above them, so a rebuild can never overwrite a batch of the original plan.
const LEGACY_MAX = HISTORICAL_LAST;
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

const MANIFEST_ACTIONS = ['create', 'update-image', 'replace'];

/**
 * Checks a manifest read from disk at run time (AGE-1465 #11): a list of entries, each with a batch
 * ID, a kind and a list of cells, each cell with its number, names, category and action. Fields the
 * plans do not read (`gaps`, `supersededBy`, `hint`, …) are left alone. An error names the file and
 * the entry or cell index, never the value found there. Both generators read `manifest.json` and
 * `--previous` through this check, so a null entry or an entry without cells stops before any plan.
 */
export function parseManifest(raw: unknown, path: string): ManifestEntry[] {
  if (!Array.isArray(raw)) throw new UsPlanError(`${path}: must hold a list of entries`);
  raw.forEach((entry: unknown, index) => {
    const at = `${path}: entry [${index}]`;
    if (!isObject(entry)) throw new UsPlanError(`${at} must be an object`);
    if (typeof entry.batch !== 'string' || !/^(?:batch|text)-\d{3}$/.test(entry.batch)) {
      throw new UsPlanError(`${at}: "batch" must be an ID such as batch-001 or text-001`);
    }
    if (entry.kind !== 'universal' && entry.kind !== 'text') {
      throw new UsPlanError(`${at}: "kind" must be "universal" or "text"`);
    }
    if (typeof entry.file !== 'string' || entry.file.trim() === '') {
      throw new UsPlanError(`${at}: "file" must be a string`);
    }
    if (entry.fileEn !== undefined && typeof entry.fileEn !== 'string') {
      throw new UsPlanError(`${at}: "fileEn" must be a string`);
    }
    if (!Array.isArray(entry.cells) || entry.cells.length === 0 || entry.cells.length > 9) {
      throw new UsPlanError(`${at}: "cells" must be a list of 1 to 9 cells`);
    }
    const slots = new Set<number>();
    const cellCount = entry.cells.length;
    entry.cells.forEach((cell: unknown, cellIndex) => {
      const where = `${at} cell [${cellIndex}]`;
      if (!isObject(cell)) throw new UsPlanError(`${where} must be an object`);
      if (typeof cell.cell !== 'number' || !Number.isInteger(cell.cell) || cell.cell < 1) {
        throw new UsPlanError(`${where}: "cell" must be a positive integer`);
      }
      if (cell.cell > cellCount || slots.has(cell.cell)) {
        throw new UsPlanError(
          `${where}: "cell" must be unique and no larger than the number of cells`
        );
      }
      slots.add(cell.cell);
      for (const field of ['category', 'name', 'nameEn'] as const) {
        const value = cell[field];
        if (typeof value !== 'string' || value.trim() === '') {
          throw new UsPlanError(`${where}: "${field}" must be a non-empty string`);
        }
      }
      if (typeof cell.action !== 'string' || !MANIFEST_ACTIONS.includes(cell.action)) {
        throw new UsPlanError(`${where}: "action" must be one of ${MANIFEST_ACTIONS.join(', ')}`);
      }
      for (const field of ['hint', 'productId'] as const) {
        if (cell[field] !== undefined && typeof cell[field] !== 'string') {
          throw new UsPlanError(`${where}: "${field}" must be a string`);
        }
      }
      if (cell.text !== undefined && typeof cell.text !== 'boolean') {
        throw new UsPlanError(`${where}: "text" must be a boolean`);
      }
      if (cell.refresh !== undefined && cell.refresh !== true) {
        throw new UsPlanError(`${where}: "refresh" must be true when present`);
      }
    });
  });
  return raw as ManifestEntry[];
}

/** Reads a manifest file and checks it (see parseManifest). */
export function readManifestFile(path: string): ManifestEntry[] {
  return parseManifest(readJsonFile(path), path);
}

function numberOfId(id: string): number | null {
  const match = /^(?:batch|text)-(\d{3})$/.exec(id);
  return match ? Number(match[1]) : null;
}

export function isUsBatchId(id: string): boolean {
  const number = numberOfId(id);
  const lastHistorical = id.startsWith('text-') ? LEGACY_MAX.text : LEGACY_MAX.batch;
  return number !== null && number > lastHistorical && number < REFRESH_FIRST_NUMBER;
}

/**
 * Fails when an entry the ledger does not own sits in the US number range (the historical
 * generator grew into it). Such an entry would be replaced or duplicated by the US plan.
 */
export function assertUsRangeFree(existing: ManifestEntry[], ledger: string[]): void {
  for (const entry of existing) {
    if (ledger.includes(entry.batch)) continue;
    if (isUsBatchId(entry.batch)) {
      throw new UsPlanError(
        `${entry.batch} in manifest.json is not in the US ledger but sits in its number range; the historical plan has grown into it`
      );
    }
  }
}

export type Snapshot = {
  categories: { name: string; products: { name: string; nameEn: string; id?: string }[] }[];
  // Names of the variants of an inventory export (Russian and English). They block a create, but
  // they are never an identity: a US product is matched to a top-level product only (AGE-1465 #19).
  variantNames?: string[];
};

export type UsCandidatesFile = {
  note?: string;
  batches: { universal: string[]; text: string[] };
  universalBatchSizes?: number[];
  redo: Omit<Candidate, 'action'>[];
  categories: { category: string; products: Omit<Candidate, 'action' | 'category'>[] }[];
  knownSynonyms?: [string, string][];
  // Product IDs of existing catalogue products that the operator has confirmed to be the products this
  // ledger imported. Nothing in the manifest records which product a US batch created, so a name and
  // category match alone is not provenance: an exact match without its ID here stops the plan (AGE-1465 #20).
  adoptProductIds?: string[];
};

export type ManifestEntry = {
  batch: string;
  kind: 'universal' | 'text';
  file: string;
  fileEn?: string;
  // Cells of the picture refresh carry `refresh: true`: the importer treats only those as updates
  // of an existing product's Russian picture, and never reuses a stored URL of another product.
  // A US cell that is already imported is an update-image cell bound by `productId` (AGE-1465 #19).
  cells: (Candidate & { cell: number; productId?: string; refresh?: true })[];
};

/** A US candidate after the snapshot is read: a create, or an update of an already imported product. */
export type UsCandidate = Candidate & { productId?: string; refresh?: true };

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

  let adoptProductIds: string[] | undefined;
  if (raw.adoptProductIds !== undefined) {
    adoptProductIds = requireIds(raw.adoptProductIds, /^.+$/, 'adoptProductIds');
  }

  let universalBatchSizes: number[] | undefined;
  if (raw.universalBatchSizes !== undefined) {
    if (
      !Array.isArray(raw.universalBatchSizes) ||
      raw.universalBatchSizes.length !== universal.length ||
      raw.universalBatchSizes.some((n) => !Number.isInteger(n) || n < 1 || n > US_BATCH_SIZE)
    ) {
      throw new UsPlanError(
        'universalBatchSizes must contain one integer from 1 to 9 per universal ID'
      );
    }
    universalBatchSizes = raw.universalBatchSizes as number[];
  }
  return {
    ...(universalBatchSizes && { universalBatchSizes }),
    ...(typeof raw.note === 'string' && { note: raw.note }),
    batches: { universal, text },
    redo: raw.redo as UsCandidatesFile['redo'],
    categories,
    ...(knownSynonyms && { knownSynonyms }),
    ...(adoptProductIds && { adoptProductIds }),
  };
}

type InventoryLike = {
  format: 'clickmoji-catalog-inventory';
  version: 1;
  categories: {
    name: string;
    products: {
      id: string;
      name: string;
      nameEn: string;
      variants?: { name: string; nameEn: string }[];
    }[];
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
    const variantNames: string[] = [];
    const categories = inventory.categories.map((category) => {
      if (!isObject(category) || !Array.isArray(category.products)) {
        throw new UsPlanError('inventory category is malformed (products must be an array)');
      }
      return {
        name: requireString(category.name, 'inventory category name'),
        products: category.products.map((product) => {
          if (!isObject(product)) throw new UsPlanError('inventory product is malformed');
          if (!Array.isArray(product.variants)) {
            throw new UsPlanError(
              `inventory product "${String(product.name)}" is malformed (variants must be an array)`
            );
          }
          for (const variant of product.variants) {
            if (!isObject(variant)) throw new UsPlanError('inventory variant is malformed');
            variantNames.push(
              requireString(variant.name, 'inventory variant name'),
              requireString(variant.nameEn, 'inventory variant nameEn')
            );
          }
          return {
            id: requireString(product.id, 'inventory product id'),
            name: requireString(product.name, 'inventory product name'),
            nameEn: requireString(product.nameEn, 'inventory product nameEn'),
          };
        }),
      };
    });
    return { categories, variantNames };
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

/** Every normalized name and English name that the snapshot already holds, variants included. */
function catalogKeys(snapshot: Snapshot): Set<string> {
  return new Set([
    ...snapshot.categories.flatMap((category) =>
      category.products.flatMap((product) => [
        normalizeName(product.name),
        normalizeName(product.nameEn),
      ])
    ),
    ...(snapshot.variantNames ?? []).map(normalizeName),
  ]);
}

/**
 * Gives every US candidate its state against the snapshot, in ledger order (AGE-1465 #19):
 *  - absent from the catalogue: a `create`;
 *  - already imported, and the snapshot is an inventory export that holds it with the exact identity
 *    (the same id, name, English name and category, and no other product or variant with that
 *    name): an `update-image` bound to that id with `refresh: true`. A fresh inventory taken after
 *    the first import therefore still plans every US product exactly once;
 *  - anything else that shares a name (no id, another English name or category, two products, or a
 *    variant): the plan stops. A name is never matched to a product on its own.
 * Variants are never targets here: the picture plan of variants is a separate step.
 */
export function planUsCandidates(file: UsCandidatesFile, snapshot: Snapshot): UsCandidate[] {
  const categoryNames = new Set(snapshot.categories.map((category) => category.name));
  const products = snapshot.categories.flatMap((category) =>
    category.products.map((product) => ({ ...product, category: category.name }))
  );
  const variantKeys = new Set((snapshot.variantNames ?? []).map(normalizeName));
  const seen = new Set<string>();
  const result: UsCandidate[] = [];

  for (const group of file.categories) {
    for (const item of group.products) {
      if (!categoryNames.has(group.category)) {
        throw new UsPlanError(`Unknown category "${group.category}" for "${item.name}"`);
      }
      const name = normalizeName(item.name);
      const nameEn = normalizeName(item.nameEn);
      if (seen.has(name)) throw new UsPlanError(`Duplicate candidate "${item.name}"`);
      seen.add(name);

      const base: UsCandidate = { ...item, category: group.category, action: 'create' };
      const hits = products.filter((product) => {
        const keys = [normalizeName(product.name), normalizeName(product.nameEn)];
        return keys.includes(name) || keys.includes(nameEn);
      });
      const variantHit = variantKeys.has(name) || variantKeys.has(nameEn);
      if (hits.length === 0 && !variantHit) {
        result.push(base);
        continue;
      }
      if (hits.length > 1 || (hits.length === 1 && variantHit)) {
        throw new UsPlanError(
          `"${item.name}" is already in the catalog under more than one name: no exact identity, stop`
        );
      }
      if (hits.length === 0) {
        throw new UsPlanError(
          `"${item.name}" is already in the catalog as a variant name; a variant is not a target`
        );
      }
      const [hit] = hits;
      if (hit!.id === undefined) {
        throw new UsPlanError(
          `"${item.name}" is already in the catalog; a picture update needs an inventory export with ids`
        );
      }
      const exact =
        normalizeName(hit!.name) === name &&
        normalizeName(hit!.nameEn) === nameEn &&
        normalizeName(hit!.category) === normalizeName(group.category);
      if (!exact) {
        throw new UsPlanError(
          `"${item.name}" is already in the catalog as "${hit!.name}" (${hit!.nameEn}, ${hit!.category}): not the same product, stop`
        );
      }
      // An exact match is still only a guess about provenance. Without the operator's explicit approval
      // of this product ID, a product that was not created by this ledger would be promoted to a refresh
      // target and its image replaced (AGE-1465 #20).
      if (!(file.adoptProductIds ?? []).includes(hit!.id)) {
        throw new UsPlanError(
          `"${item.name}" matches the existing product ${hit!.id} without a recorded provenance: add its id to adoptProductIds in candidates-us.json only after confirming it is this US product`
        );
      }
      result.push({ ...base, action: 'update-image', productId: hit!.id, refresh: true });
    }
  }
  return result;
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
  // parseUsCandidates refuses a redo list too; the planner refuses it again for a caller that skips
  // the parser, so a picture update can never enter the US plan by another route.
  if (file.redo.length > 0) {
    throw new UsPlanError(
      'redo must be empty: the US expansion only creates products; picture updates belong to scripts/emoji-refresh-batches.ts'
    );
  }

  // Known categories, unique names, and the state of each candidate against the snapshot: a create
  // for an absent product, an update bound to the id of an already imported one (planUsCandidates).
  const candidates = planUsCandidates(file, snapshot);

  // A known synonym pair must not reach the catalogue or another plan under either spelling: both
  // normalized names of every planned create are checked, against the snapshot and the other plans.
  // An update names a product that exists already, so it is not a create and is not checked here.
  const catalog = catalogKeys(snapshot);
  const taken = new Set([...catalog, ...others.flatMap((other) => other.names.map(normalizeName))]);
  // Each planned create owns its two normalized names; the owner is kept to tell a pair claimed by one
  // candidate from a pair split between two (AGE-1465 #12).
  const plannedOwner = new Map<string, string>();
  for (const item of candidates) {
    if (item.action !== 'create') continue;
    for (const key of [normalizeName(item.name), normalizeName(item.nameEn)]) {
      if (!plannedOwner.has(key)) plannedOwner.set(key, item.name);
    }
  }
  for (const [a, b] of file.knownSynonyms ?? []) {
    const na = normalizeName(a);
    const nb = normalizeName(b);
    if ((plannedOwner.has(na) && taken.has(nb)) || (plannedOwner.has(nb) && taken.has(na))) {
      throw new UsPlanError(
        `"${a}" is a known synonym of "${b}" that the catalog or another plan already has`
      );
    }
    // Neither spelling is in the catalogue or another plan, but two different candidates would add
    // both: the same product under two names. One candidate may hold both as its own names.
    const ownerA = plannedOwner.get(na);
    const ownerB = plannedOwner.get(nb);
    if (ownerA !== undefined && ownerB !== undefined && ownerA !== ownerB) {
      throw new UsPlanError(
        `"${a}" and "${b}" are known synonyms but are planned as two products ("${ownerA}", "${ownerB}")`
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

  const universalItems = candidates.filter((item) => !item.text);
  let universal: UsCandidate[][];
  if (file.universalBatchSizes) {
    if (
      file.universalBatchSizes.length !== file.batches.universal.length ||
      file.universalBatchSizes.some((n) => !Number.isInteger(n) || n < 1 || n > US_BATCH_SIZE) ||
      file.universalBatchSizes.reduce((a, b) => a + b, 0) !== universalItems.length
    ) {
      throw new UsPlanError(
        'universalBatchSizes must partition all universal candidates into batches of 1 to 9'
      );
    }
    let offset = 0;
    universal = file.universalBatchSizes.map((size) => {
      const items = universalItems.slice(offset, offset + size);
      offset += size;
      return items;
    });
  } else {
    universal = chunk(universalItems, US_BATCH_SIZE);
  }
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

type FingerprintCell = {
  // The explicit slot of a manifest cell. The importer crops and references a cell by this number
  // (`batch#cell`), not by its position in the list (AGE-1465 #10).
  cell?: number;
  category: string;
  name: string;
  nameEn: string;
  hint?: string;
  text?: boolean;
  action: string;
  productId?: string;
  refresh?: true;
};

// The slot a cell occupies, only when it is not simply its position: a sequential batch hashes
// exactly as before (the registries already hold those fingerprints), while a swap of two `cell`
// numbers under the same names changes the fingerprint and so cannot keep its ID.
const slotOf = (item: FingerprintCell, index: number) =>
  item.cell !== undefined && item.cell !== index + 1 ? { slot: item.cell } : {};

/**
 * What a batch's sheet depends on (AGE-1465 #30): its kind, and for every cell in order its product
 * identity (id, category, both names), its prompt hint, its locale (labelled or not), its action and
 * the refresh marker. The rendered prompt is hashed as well, so a change of the wording counts. The
 * ID is left out: the prompt renders a placeholder, so the same content always has one fingerprint.
 */
export function batchFingerprint(
  kind: 'universal' | 'text',
  items: readonly FingerprintCell[],
  former = false
): string {
  const cells = items.map((item, index) => ({
    productId: item.productId ?? null,
    category: item.category,
    name: item.name,
    nameEn: item.nameEn,
    hint: item.hint ?? null,
    text: item.text === true,
    action: item.action,
    refresh: item.refresh === true,
    ...slotOf(item, index),
  }));
  const prompt = batchMarkdown({
    id: 'FINGERPRINT',
    kind,
    items: items as Candidate[],
    former,
  });
  return createHash('sha256').update(JSON.stringify({ kind, cells, prompt })).digest('hex');
}

/**
 * What a drawn sheet depends on: its kind, the category, names, hint and label of every cell in order,
 * and the prompts the operator pastes. The import state of a cell (create, or update-image bound to
 * a catalogue id, with the refresh marker) is left out: a product imported from this very sheet is
 * the same picture under the same reference, and `ownsLibraryItem` (name and category) still guards
 * the stored URL. A fresh inventory taken after the first US import therefore keeps every ID (#19).
 */
export function sheetFingerprint(
  kind: 'universal' | 'text',
  items: readonly FingerprintCell[],
  former = false
): string {
  const cells = items.map((item, index) => ({
    category: item.category,
    name: item.name,
    nameEn: item.nameEn,
    hint: item.hint ?? null,
    text: item.text === true,
    ...slotOf(item, index),
  }));
  const asCandidates = items as Candidate[];
  const prompts =
    kind === 'text'
      ? [textPrompt(asCandidates, undefined, former), englishFollowUpPrompt(asCandidates)]
      : [universalPrompt(asCandidates, undefined, former)];
  return createHash('sha256').update(JSON.stringify({ kind, cells, prompts })).digest('hex');
}

/**
 * Marks the planned sheets that keep the former text: those whose fingerprint saved at issuance is
 * that of the same cells in the former wording. Changed cells match neither wording, stay unmarked
 * and are refused by changedUsBatches.
 */
export function withIssuedWording(planned: PlannedBatch[], registry: UsRegistry): PlannedBatch[] {
  const issued = new Map(registry.issued.map((entry) => [entry.batch, entry.fingerprint]));
  return planned.map((batch) =>
    issued.get(batch.id) === sheetFingerprint(batch.kind, batch.items, true)
      ? { ...batch, former: true }
      : batch
  );
}

/**
 * The sheets whose content changed under an ID the committed manifest already holds (AGE-1465 #30).
 * The US IDs are fixed by the ledger, and the importer reads a stored picture under the same
 * `batch#cell` reference, so a sheet drawn for the old cells must not be used under the same ID:
 * such a batch needs a new ID, and the old entry is retired by hand. The planner refuses the change.
 * Only the sheet counts (sheetFingerprint): a product that the first import has created turns into
 * an id-bound update-image on a fresh inventory (#19), and that is the same sheet.
 */
export function changedUsBatches(
  previous: ManifestEntry[],
  planned: PlannedBatch[],
  registry: UsRegistry = { issued: [] }
): string[] {
  const before = new Map(previous.map((entry) => [entry.batch, entry]));
  const issued = new Map(registry.issued.map((entry) => [entry.batch, entry.fingerprint]));
  return planned
    .filter((batch) => {
      // The reference is the fingerprint saved when the ID was issued: it holds for an ID that the
      // manifest no longer lists (retired, then given to other cells) and for an edit of the shared
      // prompt, which would otherwise render the same way in both sides of the comparison. An ID the
      // registry has never seen falls back to the committed entry, read with the current prompt.
      const old = before.get(batch.id);
      const reference =
        issued.get(batch.id) ??
        (old === undefined ? undefined : sheetFingerprint(old.kind, old.cells));
      return (
        reference !== undefined &&
        reference !== sheetFingerprint(batch.kind, batch.items, batch.former)
      );
    })
    .map((batch) => batch.id);
}

/**
 * The durable record of every US ID ever issued, with the fingerprint of its sheet at issuance. It is
 * kept in refresh-ids.json (the `us` field) because the rebuild publishes that file together with
 * manifest.json. It only grows: an ID retired from the ledger and the manifest stays in it, so a later
 * ledger edit cannot give that ID to different cells (AGE-1465 #24), and the sheet fingerprint
 * saved here is what a changed prompt or changed cells are compared with (#22).
 */
export type UsRegistry = { issued: { batch: string; fingerprint: string }[] };

/** Reads the `us` field of refresh-ids.json; an absent field is an empty record. */
export function parseUsRegistry(raw: unknown): UsRegistry {
  if (raw === undefined) return { issued: [] };
  if (!isObject(raw) || !Array.isArray(raw.issued)) {
    throw new UsPlanError('refresh-ids.json: "us" must be { issued: [...] }');
  }
  const seen = new Set<string>();
  const issued = raw.issued.map((entry, index) => {
    if (!isObject(entry)) {
      throw new UsPlanError(`refresh-ids.json: us.issued[${index}] is malformed`);
    }
    const batch = requireString(entry.batch, `refresh-ids.json: us.issued[${index}].batch`);
    const fingerprint = requireString(
      entry.fingerprint,
      `refresh-ids.json: us.issued[${index}].fingerprint`
    );
    if (!isUsBatchId(batch)) {
      throw new UsPlanError(`refresh-ids.json: "${batch}" is not a US ID`);
    }
    if (seen.has(batch)) throw new UsPlanError(`refresh-ids.json: us ${batch} is listed twice`);
    seen.add(batch);
    return { batch, fingerprint };
  });
  return { issued };
}

/** The record after a plan: every ID it held stays, and each planned ID new to it is added. */
export function nextUsRegistry(registry: UsRegistry, planned: PlannedBatch[]): UsRegistry {
  const known = new Map(registry.issued.map((entry) => [entry.batch, entry.fingerprint]));
  for (const batch of planned) {
    if (!known.has(batch.id)) {
      known.set(batch.id, sheetFingerprint(batch.kind, batch.items, batch.former));
    }
  }
  return { issued: [...known].map(([batch, fingerprint]) => ({ batch, fingerprint })) };
}
