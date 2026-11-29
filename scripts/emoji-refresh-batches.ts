import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import {
  describePlan,
  parseUsCandidates,
  readJsonFile,
  renderBatchMarkdown,
  UsPlanError,
  type ManifestEntry,
} from './lib/emoji-us-batches';
import {
  changedRefreshBatches,
  legacyLabelsOf,
  mergeRefreshManifest,
  ownedByUs,
  planRefreshBatches,
  refreshProductsOf,
  staleRefreshFiles,
} from './lib/emoji-refresh-batches';
import { normalizeName } from './emoji-batches';

// Builds the picture refresh of every existing global product (AGE-1465): one update-image cell
// per product, in batches of 9, with IDs from batch-101 and text-101 up. Writes only those IDs:
// batches/<id>.md and their entries in manifest.json. The source is a dated snapshot or a fresh
// inventory export from scripts/catalog-inventory.ts (--snapshot); the default is the snapshot.
// Products the US ledger owns are left out: their pictures come from the US batches.
//
// Run scripts/emoji-rebuild-all.sh for a full rebuild. It runs the historical generator first (it
// rewrites manifest.json and clears batches/), then the US expansion, then this script. The
// wrapper stages all three steps and publishes them together.
//
// Usage:
//   npx tsx scripts/emoji-refresh-batches.ts --dry-run
//   npx tsx scripts/emoji-refresh-batches.ts [--dir docs/emoji-batches] [--snapshot <file.json>]
//                                            [--previous <manifest.json>]
// --previous is the manifest from before the rebuild: the sheets to draw again are those whose cells
// changed against it. Without it, the manifest in --dir is the reference.

const DEFAULT_DIR = 'docs/emoji-batches';
const DEFAULT_SNAPSHOT = 'catalog-snapshot-2026-11-25.json';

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
  const us = parseUsCandidates(readJsonFile(join(dir, 'candidates-us.json')));
  const products = refreshProductsOf(readJsonFile(options.snapshot ?? join(dir, DEFAULT_SNAPSHOT)));
  const manifestPath = join(dir, 'manifest.json');
  const existing = readJsonFile(manifestPath) as ManifestEntry[];
  if (!Array.isArray(existing))
    throw new UsPlanError(`${manifestPath}: must hold a list of entries`);
  const previous =
    options.previous === undefined ? existing : (readJsonFile(options.previous) as ManifestEntry[]);
  if (!Array.isArray(previous)) {
    throw new UsPlanError(`${options.previous}: must hold a list of entries`);
  }

  const reserved = [...us.redo, ...us.categories.flatMap((group) => group.products)].flatMap(
    (p) => [p.name, p.nameEn]
  );
  const batches = planRefreshBatches(products, { ...legacyLabelsOf(existing), reserved });
  // Read and merged before the dry run returns, so the preview catches a malformed manifest too.
  const merged = mergeRefreshManifest(existing, batches);
  const reservedSet = new Set(reserved.map(normalizeName));
  const skipped = products.filter((product) => ownedByUs(product, reservedSet)).length;
  for (const line of describePlan(batches)) console.log(line);
  console.log(`left to the US expansion (not refreshed here): ${skipped} products`);
  if (options.dryRun) {
    console.log(`dry run: nothing written (manifest would hold ${merged.length} entries)`);
    return 0;
  }

  const batchDir = join(dir, 'batches');
  const prettierOptions = await resolveConfig(join(batchDir, 'batch.md'));
  const rendered = await Promise.all(
    batches.map(async (batch) => ({
      batch,
      markdown: await renderBatchMarkdown(batch, (source) =>
        format(source, { ...prettierOptions, parser: 'markdown' })
      ),
    }))
  );

  mkdirSync(batchDir, { recursive: true });
  for (const name of staleRefreshFiles(readdirSync(batchDir), batches)) {
    rmSync(join(batchDir, name));
  }
  for (const { batch, markdown } of rendered) {
    writeAtomic(join(batchDir, `${batch.id}.md`), markdown);
  }
  writeAtomic(manifestPath, `${JSON.stringify(merged, null, 2)}\n`);
  // A batch whose cells moved needs its sheet drawn again: the old sheet shows the old products.
  const redraw = changedRefreshBatches(previous, batches);
  console.log(
    `wrote ${rendered.length} refresh batch files and manifest.json (${merged.length} entries)`
  );
  if (redraw.length > 0) {
    console.log(`redraw these sheets before import (their cells changed): ${redraw.join(', ')}`);
  }
  return 0;
}

if (process.argv[1]?.endsWith('emoji-refresh-batches.ts')) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      if (error instanceof UsPlanError) {
        console.error(`emoji-refresh-batches: ${error.message}`);
      } else {
        console.error(
          'emoji-refresh-batches failed: unexpected error (see the stack trace only locally)'
        );
        console.error(error instanceof Error ? error.name : 'non-error');
      }
      process.exitCode = 1;
    }
  );
}
