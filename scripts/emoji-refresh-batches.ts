import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import {
  describePlan,
  parseUsCandidates,
  renderBatchMarkdown,
  UsPlanError,
  type ManifestEntry,
} from './lib/emoji-us-batches';
import {
  legacyLabelsOf,
  mergeRefreshManifest,
  planRefreshBatches,
  refreshProductsOf,
  staleRefreshFiles,
} from './lib/emoji-refresh-batches';

// Builds the picture refresh of every existing global product (AGE-1465): one update-image cell
// per product, in batches of 9, with IDs from batch-101 and text-101 up. Writes only those IDs:
// batches/<id>.md and their entries in manifest.json. The source is a dated snapshot or a fresh
// inventory export from scripts/catalog-inventory.ts (--snapshot); the default is the snapshot.
//
// Run scripts/emoji-rebuild-all.sh for a full rebuild. It runs the historical generator first (it
// rewrites manifest.json and clears batches/), then this script, then the US expansion.
//
// Usage:
//   npx tsx scripts/emoji-refresh-batches.ts --dry-run
//   npx tsx scripts/emoji-refresh-batches.ts [--dir docs/emoji-batches] [--snapshot <file.json>]

const DEFAULT_DIR = 'docs/emoji-batches';
const DEFAULT_SNAPSHOT = 'catalog-snapshot-2026-11-25.json';

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

export function parseArgs(argv: string[]) {
  const options = { dryRun: false, dir: DEFAULT_DIR, snapshot: undefined as string | undefined };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--dry-run') {
      options.dryRun = true;
    } else if (flag === '--dir' || flag === '--snapshot') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new UsPlanError(`${flag} requires a value`);
      if (flag === '--dir') options.dir = value;
      else options.snapshot = value;
    } else {
      throw new UsPlanError(`Unknown option: ${flag}`);
    }
  }
  return options;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const options = parseArgs(argv);
  const dir = options.dir;
  const us = parseUsCandidates(readJson(join(dir, 'candidates-us.json')));
  const products = refreshProductsOf(readJson(options.snapshot ?? join(dir, DEFAULT_SNAPSHOT)));
  const manifestPath = join(dir, 'manifest.json');
  const existing = readJson(manifestPath) as ManifestEntry[];

  const reserved = [...us.redo, ...us.categories.flatMap((group) => group.products)].flatMap(
    (p) => [p.name, p.nameEn]
  );
  const batches = planRefreshBatches(products, { ...legacyLabelsOf(existing), reserved });
  for (const line of describePlan(batches)) console.log(line);
  if (options.dryRun) {
    console.log('dry run: nothing written');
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
  const merged = mergeRefreshManifest(existing, batches);

  mkdirSync(batchDir, { recursive: true });
  for (const name of staleRefreshFiles(readdirSync(batchDir), batches)) {
    rmSync(join(batchDir, name));
  }
  for (const { batch, markdown } of rendered) {
    writeFileSync(join(batchDir, `${batch.id}.md`), markdown);
  }
  writeFileSync(manifestPath, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(
    `wrote ${rendered.length} refresh batch files and manifest.json (${merged.length} entries)`
  );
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
