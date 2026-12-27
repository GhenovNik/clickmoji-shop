import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { failureLines } from './lib/cli-failure';
import { assertStagedWrite } from './lib/staged-write';
import {
  assertUsRangeFree,
  changedUsBatches,
  describePlan,
  entryOf,
  isUsBatchId,
  mergeManifest,
  nextUsRegistry,
  parseUsCandidates,
  parseUsRegistry,
  planUsBatches,
  readJsonFile,
  readManifestFile,
  renderBatchMarkdown,
  snapshotFromInput,
  UsPlanError,
  withIssuedWording,
  type OtherSource,
} from './lib/emoji-us-batches';

// Builds the US expansion batches (AGE-1465) from docs/emoji-batches/candidates-us.json.
// The dedupe base is a dated snapshot, or a fresh inventory export from scripts/catalog-inventory.ts
// passed with --snapshot (the same reader accepts both). Writes only the ledger's IDs:
// batches/<id>.md and their entries in manifest.json. Run scripts/emoji-batches.ts first if
// its output is stale: it rewrites manifest.json and clears batches/, then run this script again.
//
// Usage:
//   npx tsx scripts/emoji-us-batches.ts --dry-run
//   npx tsx scripts/emoji-us-batches.ts [--dir docs/emoji-batches] [--snapshot <file.json>]

const DEFAULT_DIR = 'docs/emoji-batches';
const DEFAULT_SNAPSHOT = 'catalog-snapshot-2026-11-25.json';
// The durable record of issued IDs, shared with the picture refresh (its `us` field is this plan's).
const REGISTRY_FILE = 'refresh-ids.json';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type ReadCandidates = {
  redo: { name: string; nameEn: string }[];
  categories: { products: { name: string; nameEn: string }[] }[];
};
type ReadQueue = { items: { name: string; nameEn: string }[] };

// Writes through a temporary file in the same folder, so a reader never sees a half-written file.
function writeAtomic(path: string, content: string) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content, { flag: 'wx' });
  renameSync(temp, path);
}

export function parseArgs(argv: string[]) {
  const options = {
    dryRun: false,
    dir: DEFAULT_DIR,
    snapshot: undefined as string | undefined,
    previous: undefined as string | undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--dry-run') {
      options.dryRun = true;
    } else if (flag === '--dir' || flag === '--snapshot' || flag === '--previous') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new UsPlanError(`${flag} requires a value`);
      if (flag === '--dir') options.dir = value;
      else if (flag === '--snapshot') options.snapshot = value;
      else options.previous = value;
    } else {
      throw new UsPlanError(`Unknown option: ${flag}`);
    }
  }
  return options;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const options = parseArgs(argv);
  const dir = options.dir;
  const file = parseUsCandidates(readJsonFile(join(dir, 'candidates-us.json')));
  const snapshot = snapshotFromInput(readJsonFile(options.snapshot ?? join(dir, DEFAULT_SNAPSHOT)));
  const previous = readJsonFile(join(dir, 'candidates.json')) as ReadCandidates;
  const queue = readJsonFile(join(dir, 'queue-candidates.json')) as ReadQueue;

  const others: OtherSource[] = [
    {
      source: 'candidates.json',
      names: [...previous.redo, ...previous.categories.flatMap((group) => group.products)].flatMap(
        (p) => [p.name, p.nameEn]
      ),
    },
    {
      source: 'queue-candidates.json',
      names: queue.items.flatMap((item) => [item.name, item.nameEn]),
    },
  ];

  const planned = planUsBatches(file, snapshot, others);
  for (const line of describePlan(planned)) console.log(line);
  // A fresh inventory after the first import holds some of these products already: they are planned
  // as updates bound to their ids, the rest as creates (AGE-1465 #19).
  const cells = planned.flatMap((batch) => batch.items);
  const updates = cells.filter((item) => item.action === 'update-image').length;
  console.log(
    `already imported (update-image, bound by id): ${updates}; to create: ${cells.length - updates}`
  );

  // The manifest is read and merged before the dry run returns, so the preview catches a missing or
  // malformed manifest and a ledger collision (AGE-1465), not only the first real write.
  const manifestPath = join(dir, 'manifest.json');
  // Checked at run time, entry by entry: a null entry or an entry without cells stops here (#11).
  const existing = readManifestFile(manifestPath);
  const ledger = [...file.batches.universal, ...file.batches.text];
  assertUsRangeFree(existing, ledger);
  // The committed manifest is the reference for changed sheets (the rebuild passes it as --previous,
  // because the historical step has already dropped the US entries from the staged copy).
  const committed = options.previous === undefined ? existing : readManifestFile(options.previous);
  // Every US ID ever issued, with its sheet fingerprint at issuance (the `us` field of
  // refresh-ids.json). It outlives the manifest entry: a retired ID cannot be reissued to other cells
  // or to a reworded prompt (AGE-1465 #22, #24). A missing file or field is an empty record.
  const registryPath = join(dir, REGISTRY_FILE);
  const registryFile = existsSync(registryPath) ? readJsonFile(registryPath) : undefined;
  if (registryFile !== undefined && !isRecord(registryFile)) {
    throw new UsPlanError(`${registryPath}: must hold an object`);
  }
  const registryRaw = registryFile as Record<string, unknown> | undefined;
  const usRegistry = parseUsRegistry(registryRaw?.us);
  const issuedUs = new Set(usRegistry.issued.map(({ batch }) => batch));
  const missingUs = committed.filter(({ batch }) => isUsBatchId(batch) && !issuedUs.has(batch));
  if (missingUs.length > 0) {
    throw new UsPlanError(
      `${registryPath}: missing issued US IDs: ${missingUs.map(({ batch }) => batch).join(', ')}; restore the registry before rebuilding`
    );
  }
  const batches = withIssuedWording(planned, usRegistry);
  const changed = changedUsBatches(committed, batches, usRegistry);
  if (changed.length > 0) {
    throw new UsPlanError(
      `${changed.join(', ')}: the cells or the prompt changed under an ID that was already issued, and its sheet may already be drawn; ` +
        'the importer would reuse the stored picture of that reference. Move the changed batch to an ID that was never issued ' +
        '(ledger in candidates-us.json), and retire the old entry and its .md by hand'
    );
  }
  const nextUs = nextUsRegistry(usRegistry, batches);
  const merged = mergeManifest(existing, batches.map(entryOf), ledger);
  if (options.dryRun) {
    console.log(`dry run: nothing written (manifest would hold ${merged.length} entries)`);
    return 0;
  }
  assertStagedWrite();

  const prettierOptions = await resolveConfig(join(dir, 'batches', 'batch.md'));
  const rendered = await Promise.all(
    batches.map(async (batch) => ({
      batch,
      markdown: await renderBatchMarkdown(batch, (source) =>
        format(source, { ...prettierOptions, parser: 'markdown' })
      ),
    }))
  );

  mkdirSync(join(dir, 'batches'), { recursive: true });
  for (const { batch, markdown } of rendered) {
    writeAtomic(join(dir, 'batches', `${batch.id}.md`), markdown);
  }
  // The registry is written before the manifest, so a manifest never names an ID the registry lacks.
  // The refresh step owns `schema_version` and `issued`; they stay as they are.
  const registryOut = {
    schema_version: 1,
    issued: [],
    ...(registryRaw ?? {}),
    us: nextUs,
  };
  writeAtomic(registryPath, `${JSON.stringify(registryOut, null, 2)}\n`);
  writeAtomic(manifestPath, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(
    `wrote ${rendered.length} batch files, ${REGISTRY_FILE} and manifest.json (${merged.length} entries)`
  );
  return 0;
}

if (process.argv[1]?.endsWith('emoji-us-batches.ts')) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      for (const line of failureLines('emoji-us-batches', error)) console.error(line);
      process.exitCode = 1;
    }
  );
}
