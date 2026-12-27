import 'dotenv/config';
import { cleanupInactiveGuests, resolveGuestInactiveDays } from '../src/lib/guest-cleanup';
import { OperatorError } from '../src/lib/operator-error';
import { openDatabase, runDatabaseScript } from './lib/database-script';

// Deletes server-backed guest accounts inactive for at least `--inactive-days` (or
// GUEST_CLEANUP_INACTIVE_DAYS, default 30). Callable on demand or by an external scheduler.
// Pass `--dry-run` to report eligible guest counts without deleting anything.

function parseArgs(argv: string[]): { inactiveDays: number; dryRun: boolean } {
  let rawDays: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--inactive-days') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new OperatorError('Missing value for --inactive-days');
      }
      rawDays = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--inactive-days=')) {
      rawDays = arg.slice('--inactive-days='.length);
      continue;
    }
    throw new OperatorError(`Unknown argument: ${arg}`);
  }

  return {
    inactiveDays: resolveGuestInactiveDays(rawDays),
    dryRun,
  };
}

async function main() {
  // The arguments first: a wrong one is explained in words and opens nothing.
  const { inactiveDays, dryRun } = parseArgs(process.argv.slice(2));
  const prisma = await openDatabase();
  const result = await cleanupInactiveGuests({ db: prisma, inactiveDays, dryRun });

  // .github/workflows/guest-cleanup.yml reads this line.
  console.log(
    JSON.stringify({
      action: 'guest-cleanup',
      dryRun: result.dryRun,
      inactiveDays: result.inactiveDays,
      cutoff: result.cutoff.toISOString(),
      matchedCount: result.matchedCount,
      deletedCount: result.deletedCount,
      refusedCount: result.refusedCount ?? 0,
    })
  );
}

void runDatabaseScript('Guest cleanup failed:', main);
