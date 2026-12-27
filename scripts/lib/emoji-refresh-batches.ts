import {
  batchMarkdown,
  chunk,
  normalizeName,
  type Candidate,
  type PlannedBatch,
} from '../emoji-batches';
import {
  batchFingerprint,
  entryOf,
  mergeManifest,
  parseUsRegistry,
  REFRESH_FIRST_NUMBER,
  UsPlanError,
  type ManifestEntry,
  type UsRegistry,
} from './emoji-us-batches';

// Pure planning for the picture refresh of the common catalogue (AGE-1465). No file system, no
// network, no database: scripts/emoji-refresh-batches.ts does the I/O.
//
// Every existing global product gets exactly one `update-image` cell, in the order of the source.
// Products whose legacy picture carries a label (text: true in the historical manifest) go to
// text batches (Russian and English); every other product goes to a text-free batch. The IDs start
// at REFRESH_FIRST_NUMBER, so they never overlap the original plan (batch-001…014, text-001…009)
// or the US expansion (batch-015, batch-016, text-010).
//
// An ID belongs to the content of its batch, not to its position (AGE-1465 #30). A batch whose
// fingerprint matches the previous plan keeps its ID. A batch that changed (a product added, removed
// or moved, a label, a prompt or a product's identity) takes the lowest free number, and no number
// that was ever issued is given out again. A sheet drawn for an old ID therefore can never be read
// for a new cell, and a stored picture URL is never reused across a changed batch.

export { REFRESH_FIRST_NUMBER, batchFingerprint };
export const REFRESH_BATCH_SIZE = 9;
// The last ID the three-digit form can hold. A fourth digit would not match the ID pattern of the
// importer and of the stale-file check, so the plan stops before it.
const LAST_REFRESH_NUMBER = 999;

// One existing product from a dated snapshot (no id) or a fresh inventory export (with id).
// Variants are not targets: a variant has its own picture slot and is not part of this plan.
export type RefreshProduct = { id?: string; category: string; name: string; nameEn: string };

// `refresh: true` marks the cell for the importer (see ManifestCell in src/lib/services/emoji-batch-import.ts).
export type RefreshCandidate = Candidate & { productId?: string; refresh?: true };

export type RefreshOptions = {
  // Normalized names of products whose picture carries a label (Russian and English text batch).
  textNames: ReadonlySet<string>;
  // Normalized name → description used in the prompt.
  hints: ReadonlyMap<string, string>;
  // Names of new products (the US expansion). A refresh target must never be one of them.
  reserved: readonly string[];
  // The refresh entries of the previous plan. A batch whose content is unchanged keeps its ID.
  previous?: readonly ManifestEntry[];
  // Every refresh ID ever issued (the registry, see RefreshRegistry). None of them is given out again.
  issued?: readonly string[];
  // The fingerprint each issued ID was given when it was issued (the registry, ID → fingerprint). An
  // ID is kept only while the new content still has that fingerprint. Without it the previous entry
  // is fingerprinted again with the current prompt template, and an edit of the template would leave
  // both fingerprints equal under the old ID (AGE-1465 #21).
  issuedFingerprints?: ReadonlyMap<string, string>;
};

// The durable record of issued IDs, written next to manifest.json as refresh-ids.json. It only grows:
// a retired ID stays in it, so a later plan can never reuse its number (AGE-1465 #30).
export type RefreshRegistry = {
  schema_version: 1;
  issued: { batch: string; fingerprint: string }[];
  // The record of the US expansion (scripts/emoji-us-batches.ts). This plan never changes it, and
  // writes it back as it read it.
  us?: UsRegistry;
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
 * The products a refresh leaves to the US expansion: a name the US ledger owns (a new product, or a
 * product it already created) has its picture planned there, so the refresh skips it. A fresh
 * inventory taken after the US import therefore still refreshes the rest of the catalogue.
 */
export function ownedByUs(product: RefreshProduct, reserved: ReadonlySet<string>): boolean {
  return reserved.has(normalizeName(product.name)) || reserved.has(normalizeName(product.nameEn));
}

/**
 * Plans one `update-image` cell per product that the US ledger does not own. Fails closed on: a
 * product name or English name that repeats another product's (the import links by name, so a repeat
 * would be ambiguous), an empty plan (it would delete every refresh batch), and an ID past 999.
 */
export function planRefreshBatches(
  products: RefreshProduct[],
  options: RefreshOptions
): PlannedBatch[] {
  const reserved = new Set(options.reserved.map(normalizeName));
  const targets = products.filter((product) => !ownedByUs(product, reserved));
  if (targets.length === 0) {
    throw new UsPlanError(
      'the source holds no refreshable product: an empty plan would delete the refresh batches'
    );
  }

  // Each product claims its normalized names; a name claimed by another product fails the plan.
  // A product's own Russian and English names may coincide, and that is not a repeat.
  const owners = new Map<string, string>();
  for (const product of targets) {
    const keys = new Set([normalizeName(product.name), normalizeName(product.nameEn)]);
    for (const key of keys) {
      const owner = owners.get(key);
      if (owner !== undefined) {
        throw new UsPlanError(`"${product.name}" repeats the name of "${owner}"`);
      }
      owners.set(key, product.name);
    }
  }

  const candidates: RefreshCandidate[] = targets.map((product) => {
    const key = normalizeName(product.name);
    const hint = options.hints.get(key);
    const text = options.textNames.has(key);
    return {
      category: product.category,
      name: product.name,
      nameEn: product.nameEn,
      action: 'update-image',
      refresh: true,
      ...(hint !== undefined && { hint }),
      ...(text && { text: true }),
      ...(product.id !== undefined && { productId: product.id }),
    };
  });

  // Universal batches first, then text batches; inside each, the order of the source.
  const drafts: {
    kind: 'universal' | 'text';
    items: RefreshCandidate[];
    id?: string;
    former?: boolean;
  }[] = [
    ...chunk(
      candidates.filter((item) => !item.text),
      REFRESH_BATCH_SIZE
    ).map((items) => ({ kind: 'universal' as const, items })),
    ...chunk(
      candidates.filter((item) => item.text),
      REFRESH_BATCH_SIZE
    ).map((items) => ({ kind: 'text' as const, items })),
  ];

  // Numbers that may not be given out, per namespace (batch-NNN and text-NNN): every ID the registry
  // issued and every refresh ID of the previous plan. A retired ID therefore keeps its number for good.
  const used: Record<'batch' | 'text', Set<number>> = { batch: new Set(), text: new Set() };
  for (const id of [...(options.issued ?? []), ...(options.previous ?? []).map((e) => e.batch)]) {
    const number = refreshIdNumber(id);
    if (number !== null) used[id.startsWith('text-') ? 'text' : 'batch'].add(number);
  }

  // Pass 1: a batch whose fingerprint matches an entry of the previous plan keeps that entry's ID.
  // The fingerprint of an entry is the one persisted when its ID was issued, when the registry has
  // it: a changed prompt template then gives the batch another fingerprint, so it takes a new ID and
  // the old one stays reserved, instead of the importer serving the old stored picture.
  const previousByFingerprint = new Map<string, string>();
  for (const entry of options.previous ?? []) {
    if (!isRefreshId(entry.batch)) continue;
    const fingerprint =
      options.issuedFingerprints?.get(entry.batch) ?? batchFingerprint(entry.kind, entry.cells);
    if (!previousByFingerprint.has(fingerprint))
      previousByFingerprint.set(fingerprint, entry.batch);
  }
  const claimed = new Set<string>();
  for (const draft of drafts) {
    // An ID issued before OBJECT_ONLY_LINE is found by the former wording, and keeps it.
    for (const former of [false, true]) {
      const id = previousByFingerprint.get(batchFingerprint(draft.kind, draft.items, former));
      if (id === undefined || claimed.has(id)) continue;
      draft.id = id;
      draft.former = former;
      claimed.add(id);
      break;
    }
  }

  // Pass 2: a changed or new batch takes the lowest free number of its own namespace. No wraparound:
  // when the range is used up the plan stops, rather than reusing a number.
  for (const draft of drafts) {
    if (draft.id !== undefined) continue;
    const prefix = draft.kind === 'text' ? 'text' : 'batch';
    const taken = used[prefix];
    let number = REFRESH_FIRST_NUMBER;
    while (number <= LAST_REFRESH_NUMBER && taken.has(number)) number++;
    if (number > LAST_REFRESH_NUMBER) {
      throw new UsPlanError(
        `the refresh plan needs more than ${LAST_REFRESH_NUMBER - REFRESH_FIRST_NUMBER + 1} ${prefix} IDs ` +
          `(${prefix}-${REFRESH_FIRST_NUMBER}…${prefix}-${LAST_REFRESH_NUMBER}); no issued ID is reused`
      );
    }
    taken.add(number);
    draft.id = `${prefix}-${String(number).padStart(3, '0')}`;
  }

  return drafts.map(({ kind, items, id, former }): PlannedBatch => ({
    id: id!,
    kind,
    items,
    ...(former && { former }),
  }));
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

/**
 * The refresh batches whose cells now name other products than the manifest holds: their sheets
 * drawn for the old cells must be drawn again before import. A batch that is new counts too.
 */
export function changedRefreshBatches(
  existing: ManifestEntry[],
  planned: PlannedBatch[]
): string[] {
  const before = new Map(existing.map((entry) => [entry.batch, entry]));
  return planned
    .filter((batch) => {
      const previous = before.get(batch.id);
      if (!previous) return true;
      const names = (cells: { name: string; productId?: string }[]) =>
        cells.map((cell) => `${cell.productId ?? ''}|${cell.name}`).join('\n');
      return names(previous.cells) !== names(batch.items);
    })
    .map((batch) => batch.id);
}

/** The refresh batch files of `names` that the plan no longer produces (a shorter snapshot). */
export function staleRefreshFiles(names: string[], planned: PlannedBatch[]): string[] {
  const keep = new Set(planned.map((batch) => `${batch.id}.md`));
  return names.filter((name) => {
    const match = /^((?:batch|text)-\d{3})\.md$/.exec(name);
    return match !== null && isRefreshId(match[1]!) && !keep.has(name);
  });
}

/** The IDs a registry holds, in the order it lists them. An unreadable registry fails closed. */
export function parseRefreshRegistry(raw: unknown): RefreshRegistry {
  if (!isObject(raw) || raw.schema_version !== 1 || !Array.isArray(raw.issued)) {
    throw new UsPlanError('refresh-ids.json: unsupported registry (schema_version 1, issued list)');
  }
  const seen = new Set<string>();
  const issued = raw.issued.map((entry, index) => {
    if (!isObject(entry)) throw new UsPlanError(`refresh-ids.json: issued[${index}] is malformed`);
    const batch = requireString(entry.batch, `refresh-ids.json: issued[${index}].batch`);
    const fingerprint = requireString(
      entry.fingerprint,
      `refresh-ids.json: issued[${index}].fingerprint`
    );
    if (!isRefreshId(batch) || refreshIdNumber(batch)! > LAST_REFRESH_NUMBER) {
      throw new UsPlanError(`refresh-ids.json: "${batch}" is not a refresh ID`);
    }
    if (seen.has(batch)) throw new UsPlanError(`refresh-ids.json: ${batch} is listed twice`);
    seen.add(batch);
    return { batch, fingerprint };
  });
  return {
    schema_version: 1,
    issued,
    ...(raw.us !== undefined && { us: parseUsRegistry(raw.us) }),
  };
}

/**
 * The registry after a plan: every ID it held stays, and each planned ID is added with the
 * fingerprint of its content. A retired ID is never removed.
 */
export function nextRefreshRegistry(
  registry: RefreshRegistry,
  planned: PlannedBatch[]
): RefreshRegistry {
  const known = new Map(registry.issued.map((entry) => [entry.batch, entry.fingerprint]));
  for (const batch of planned) {
    if (!known.has(batch.id)) {
      known.set(batch.id, batchFingerprint(batch.kind, batch.items, batch.former));
    }
  }
  return {
    schema_version: 1,
    issued: [...known].map(([batch, fingerprint]) => ({ batch, fingerprint })),
    ...(registry.us !== undefined && { us: registry.us }),
  };
}

/**
 * Fails closed when a refresh ID that the manifest names is missing from the registry. nextRefreshRegistry
 * only keeps the IDs it holds and the planned ones, so writing such a plan would drop the ID for good and
 * a later plan could issue its number again to other content (AGE-1465 #19). Restore the registry, or
 * migrate the listed entries into it by hand, before planning.
 */
export function requireRegistryCovers(
  registry: RefreshRegistry,
  manifestIds: readonly string[]
): void {
  const known = new Set(registry.issued.map((entry) => entry.batch));
  const missing = [...new Set(manifestIds.filter((id) => isRefreshId(id)))]
    .filter((id) => !known.has(id))
    .sort();
  if (missing.length > 0) {
    throw new UsPlanError(
      `refresh-ids.json does not list ${missing.join(', ')}, which the manifest still names. ` +
        'The plan would drop these IDs from the registry and could issue them again; restore refresh-ids.json, then rerun'
    );
  }
}
