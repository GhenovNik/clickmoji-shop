import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { safeErrorTag } from '../src/lib/services/catalog-image-http';
import {
  DEFAULT_HEAD_CONCURRENCY,
  DEFAULT_SIZE_THRESHOLD_BYTES,
  buildCatalogInventory,
  formatInventorySummary,
  inventoryExitCode,
  type CatalogInventoryDbReader,
} from '../src/lib/services/catalog-inventory';
import { assertAuditOutputPath, assertPathOutsideRepo } from '../src/lib/services/safe-paths';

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
//   --concurrency <n>          Parallel HEAD workers (default 8)
//   --size-threshold <bytes>   Oversize threshold (default 100000)
//   -h, --help                 Show this help message

// Operator mistakes (flags, output path, missing DATABASE_URL). Their messages carry no secrets,
// so they are printed as they are; every other failure is reduced to a safe error tag.
class UsageError extends Error {}

// Node's timers hold a delay of at most 2^31-1 ms; a larger AbortSignal.timeout throws or fires early.
const MAX_TIMER_MS = 2_147_483_647;

const USAGE = [
  'Usage: DATABASE_URL=... npx tsx scripts/catalog-inventory.ts --out <file.json> [options]',
  '',
  'SELECT-only inventory of categories, global products and variants plus a HEAD probe of every',
  'effective picture URL. No writes, no GET bodies, no URLs in the export.',
  '',
  'Options:',
  '  --out <file.json>          Safe inventory export outside the repository (required)',
  `  --timeout-ms <ms>          Per-URL HEAD timeout (default 15000, at most ${MAX_TIMER_MS})`,
  `  --concurrency <n>          Parallel HEAD workers (default ${DEFAULT_HEAD_CONCURRENCY})`,
  `  --size-threshold <bytes>   Oversize threshold (default ${DEFAULT_SIZE_THRESHOLD_BYTES})`,
  '  -h, --help                 Show this help message',
].join('\n');

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new UsageError(`Flag ${name} requires a value`);
  return value;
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

// Writes the export through a file created exclusively next to the target, then renames it into
// place. The path is checked again here: the checks before the database reads cannot see a parent
// directory replaced since. A rename replaces a link at the target without following it.
function writeInventoryExport(outPath: string, content: string) {
  assertPathOutsideRepo(outPath);
  assertAuditOutputPath(outPath);
  mkdirSync(dirname(outPath), { recursive: true });
  const temp = join(
    dirname(outPath),
    `.${basename(outPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  writeFileSync(temp, content, { flag: 'wx' });
  try {
    assertPathOutsideRepo(temp);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  renameSync(temp, outPath);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const out = flagValue(argv, '--out');
  if (!out)
    throw new UsageError('--out is required (write the safe inventory export outside the repo)');
  const outPath = resolve(out);
  // Checked before the database is opened: the export never lands inside the repository.
  try {
    assertAuditOutputPath(outPath);
  } catch {
    throw new UsageError(
      '--out must be a plain file outside the repository (not a link or a directory)'
    );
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
      timeoutMs: positiveInt(flagValue(argv, '--timeout-ms'), 15_000, '--timeout-ms', MAX_TIMER_MS),
      concurrency: positiveInt(
        flagValue(argv, '--concurrency'),
        DEFAULT_HEAD_CONCURRENCY,
        '--concurrency'
      ),
      sizeThresholdBytes: positiveInt(
        flagValue(argv, '--size-threshold'),
        DEFAULT_SIZE_THRESHOLD_BYTES,
        '--size-threshold'
      ),
    });
    writeInventoryExport(outPath, `${JSON.stringify(inventory, null, 2)}\n`);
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
      if (error instanceof UsageError) {
        console.error(`catalog-inventory: ${error.message}`);
      } else {
        console.error(`catalog-inventory failed: ${safeErrorTag(error)}`);
      }
      process.exitCode = 1;
    }
  );
}
