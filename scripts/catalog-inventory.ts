import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { safeErrorTag } from '../src/lib/services/catalog-image-http';
import {
  DEFAULT_DB_TIMEOUT_MS,
  DEFAULT_HEAD_CONCURRENCY,
  MAX_HEAD_CONCURRENCY,
  DEFAULT_SIZE_THRESHOLD_BYTES,
  MAX_DB_TIMEOUT_MS,
  InventoryDatabaseReadError,
  buildCatalogInventory,
  formatInventorySummary,
  inventoryExitCode,
  type CatalogInventoryDbReader,
} from '../src/lib/services/catalog-inventory';
import { ExportRefused, prepareExportTarget, writeExportNoOverwrite } from './lib/inventory-export';

// Read-only inventory of the common catalogue (AGE-1465). The database is opened in a read-only
// transaction; every effective picture URL is checked with HEAD only. The JSON export carries ids,
// names and picture states, never URLs, and is written outside the repository.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/catalog-inventory.ts --out <file.json> [options]
//
// Options:
//   --out <file.json>          Where to write the safe inventory export (outside the repo, required)
//   --timeout-ms <ms>          Per-URL HEAD timeout (default 15000)
//   --db-timeout-ms <ms>       Bound of the read-only database transaction (default 60000)
//   --concurrency <n>          Parallel HEAD workers (default 8)
//   --size-threshold <bytes>   Oversize threshold (default 100000)
//   -h, --help                 Show this help message

// Operator mistakes (flags, output path, missing DATABASE_URL). Their messages carry no secrets,
// so they are printed as they are; every other failure is reduced to a safe error tag.
class UsageError extends Error {}

// Node's timers hold a delay of at most 2^31-1 ms; a larger AbortSignal.timeout throws or fires early.
const MAX_TIMER_MS = 2_147_483_647;
// The most parallel HEAD requests the CLI starts (AGE-1465 review: an unbounded --concurrency).

const USAGE = [
  'Usage: DATABASE_URL=... npx tsx scripts/catalog-inventory.ts --out <file.json> [options]',
  '',
  'SELECT-only inventory of categories, global products and variants plus a HEAD probe of every',
  'effective picture URL. No writes, no GET bodies, no URLs in the export.',
  '',
  'Options:',
  '  --out <file.json>          New export file in an existing private folder you own, outside the repository (required; never overwritten)',
  `  --timeout-ms <ms>          Per-URL HEAD timeout (default 15000, at most ${MAX_TIMER_MS})`,
  `  --db-timeout-ms <ms>       Bound of the one read-only database transaction (default ${DEFAULT_DB_TIMEOUT_MS}, at most ${MAX_DB_TIMEOUT_MS})`,
  `  --concurrency <n>          Parallel HEAD workers (default ${DEFAULT_HEAD_CONCURRENCY}, at most ${MAX_HEAD_CONCURRENCY})`,
  `  --size-threshold <bytes>   Oversize threshold (default ${DEFAULT_SIZE_THRESHOLD_BYTES})`,
  '  -h, --help                 Show this help message',
].join('\n');

const VALUE_FLAGS = [
  '--out',
  '--timeout-ms',
  '--db-timeout-ms',
  '--concurrency',
  '--size-threshold',
] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

/**
 * Reads the whole argument list once (AGE-1465 #4). An unknown option (a misspelled `--concurency`),
 * a repeated option and a stray positional argument are refused before anything starts, instead of
 * being ignored or resolved to the first occurrence. `--flag=value` is accepted as `--flag value`.
 */
export function parseFlags(argv: string[]): Partial<Record<ValueFlag, string>> {
  const found: Partial<Record<ValueFlag, string>> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) {
      // The text of an unknown argument is never printed: an operator may pass a DATABASE_URL by mistake,
      // and that URL carries credentials. Only the position is reported (AGE-1465 review, catalog-inventory).
      throw new UsageError(
        name.startsWith('-')
          ? `Unknown option at argument ${i + 1}`
          : `Unexpected argument at position ${i + 1} (value not shown)`
      );
    }
    const flag = name as ValueFlag;
    if (found[flag] !== undefined) throw new UsageError(`Option ${flag} was given more than once`);
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (!value || value.startsWith('--')) throw new UsageError(`Flag ${flag} requires a value`);
    found[flag] = value;
  }
  return found;
}

function positiveInt(
  raw: string | undefined,
  fallback: number,
  label: string,
  max = Number.MAX_SAFE_INTEGER
): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new UsageError(`Invalid ${label}: expected a positive integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UsageError(`Invalid ${label}: expected a positive integer`);
  }
  if (value > max) throw new UsageError(`Invalid ${label}: at most ${max}`);
  return value;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  // All flags are read and checked here, before the output path is prepared or the database is opened.
  const flags = parseFlags(argv);
  const timeoutMs = positiveInt(flags['--timeout-ms'], 15_000, '--timeout-ms', MAX_TIMER_MS);
  const dbTimeoutMs = positiveInt(
    flags['--db-timeout-ms'],
    DEFAULT_DB_TIMEOUT_MS,
    '--db-timeout-ms',
    MAX_DB_TIMEOUT_MS
  );
  // A hard ceiling: mapWithConcurrency starts one worker per URL up to this number, so an unbounded value
  // would open the whole catalogue's HEAD workload at once and turn healthy images into unknowns.
  const concurrency = positiveInt(
    flags['--concurrency'],
    DEFAULT_HEAD_CONCURRENCY,
    '--concurrency',
    MAX_HEAD_CONCURRENCY
  );
  const sizeThresholdBytes = positiveInt(
    flags['--size-threshold'],
    DEFAULT_SIZE_THRESHOLD_BYTES,
    '--size-threshold'
  );
  const out = flags['--out'];
  if (!out)
    throw new UsageError('--out is required (write the safe inventory export outside the repo)');
  const outPath = resolve(out);
  // Checked before the database is opened: an existing folder the operator owns, a new name, outside
  // the repository (scripts/lib/inventory-export.ts holds the trust model).
  try {
    prepareExportTarget(outPath);
  } catch (error) {
    if (error instanceof ExportRefused) throw new UsageError(error.message);
    throw error;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new UsageError(
      'DATABASE_URL is not set in the environment (read-only SELECT is required)'
    );
  }

  const prisma = new PrismaClient({ adapter: createPrismaPgAdapter() });
  try {
    const inventory = await buildCatalogInventory(prisma as unknown as CatalogInventoryDbReader, {
      timeoutMs,
      dbTimeoutMs,
      concurrency,
      sizeThresholdBytes,
    });
    // Checked again right before the write; never replaces an existing file.
    writeExportNoOverwrite(outPath, `${JSON.stringify(inventory, null, 2)}\n`);
    for (const line of formatInventorySummary(inventory.counts)) console.log(line);
    console.log(`Inventory written to ${outPath}`);
    return inventoryExitCode(inventory.counts);
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1]?.endsWith('catalog-inventory.ts')) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      if (error instanceof UsageError || error instanceof ExportRefused) {
        console.error(`catalog-inventory: ${error.message}`);
      } else {
        const details =
          error instanceof InventoryDatabaseReadError
            ? ` ${error.phase}${error.diagnostic ? ` ${error.diagnostic}` : ''}`
            : '';
        console.error(`catalog-inventory failed: ${safeErrorTag(error)}${details}`);
      }
      process.exitCode = 1;
    }
  );
}
