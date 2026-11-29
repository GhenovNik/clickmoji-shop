import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import {
  describePlan,
  entryOf,
  mergeManifest,
  parseUsCandidates,
  planUsBatches,
  renderBatchMarkdown,
  snapshotFromInput,
  UsPlanError,
  type ManifestEntry,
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

type ReadCandidates = {
  redo: { name: string; nameEn: string }[];
  categories: { products: { name: string; nameEn: string }[] }[];
};
type ReadQueue = { items: { name: string; nameEn: string }[] };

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
  const file = parseUsCandidates(readJson(join(dir, 'candidates-us.json')));
  const snapshot = snapshotFromInput(readJson(options.snapshot ?? join(dir, DEFAULT_SNAPSHOT)));
  const previous = readJson(join(dir, 'candidates.json')) as ReadCandidates;
  const queue = readJson(join(dir, 'queue-candidates.json')) as ReadQueue;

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

  const batches = planUsBatches(file, snapshot, others);
  for (const line of describePlan(batches)) console.log(line);
  if (options.dryRun) {
    console.log('dry run: nothing written');
    return 0;
  }

  const prettierOptions = await resolveConfig(join(dir, 'batches', 'batch.md'));
  const rendered = await Promise.all(
    batches.map(async (batch) => ({
      batch,
      markdown: await renderBatchMarkdown(batch, (source) =>
        format(source, { ...prettierOptions, parser: 'markdown' })
      ),
    }))
  );

  const manifestPath = join(dir, 'manifest.json');
  const existing = readJson(manifestPath) as ManifestEntry[];
  const ledger = [...file.batches.universal, ...file.batches.text];
  const merged = mergeManifest(existing, batches.map(entryOf), ledger);

  mkdirSync(join(dir, 'batches'), { recursive: true });
  for (const { batch, markdown } of rendered) {
    writeFileSync(join(dir, 'batches', `${batch.id}.md`), markdown);
  }
  writeFileSync(manifestPath, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`wrote ${rendered.length} batch files and manifest.json (${merged.length} entries)`);
  return 0;
}

if (process.argv[1]?.endsWith('emoji-us-batches.ts')) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      if (error instanceof UsPlanError) {
        console.error(`emoji-us-batches: ${error.message}`);
      } else {
        console.error(
          'emoji-us-batches failed: unexpected error (see the stack trace only locally)'
        );
        console.error(error instanceof Error ? error.name : 'non-error');
      }
      process.exitCode = 1;
    }
  );
}
