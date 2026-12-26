import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { safeErrorTag } from '../src/lib/services/catalog-image-http';
import { readOnlyTransaction } from '../src/lib/services/missing-pictures-report';

// Step 3 of a rollback below own variants (AGE-1980, docs/ops.md): counts the variants with an
// owner. Prints the number and never a name. DATABASE_URL is read strictly from process.env (never
// from .env), and neither the address nor a driver message that may contain it is ever printed.

const USAGE = [
  'Usage: DATABASE_URL=... npm run --silent check:own-variants -- --drained-at <time>',
  '',
  'Counts the own variants of people. Exit code 0: there is none. Anything else: do not roll back.',
  '',
  'Options:',
  '  --drained-at <time>  When the drain was over, 30 minutes after the last closing of an old',
  '                       address: an ISO time with its zone, for example 2026-12-25T18:30:00Z.',
  '                       A count before it proves nothing.',
  '  -h, --help           Show this help message',
].join('\n');

const ISO_WITH_ZONE = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/;

/** The time, or null. A date that is not in the calendar would otherwise move to the next month. */
function readTime(value: string): Date | null {
  const day = ISO_WITH_ZONE.exec(value)?.[1];
  if (!day) return null;
  const midnight = new Date(`${day}T00:00:00Z`);
  const time = new Date(value);
  if (Number.isNaN(midnight.getTime()) || Number.isNaN(time.getTime())) return null;
  return midnight.toISOString().startsWith(day) ? time : null;
}

async function main() {
  process.exitCode = 1;
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
    console.log(USAGE);
    process.exitCode = 0;
    return;
  }
  const drainedAt = args.length === 2 && args[0] === '--drained-at' ? readTime(args[1]) : null;
  if (!drainedAt) {
    console.error(USAGE);
    return;
  }
  if (!process.env.DATABASE_URL?.trim()) {
    console.error('check-own-variants failed: MISSING_DATABASE_URL');
    return;
  }
  const prisma = new PrismaClient({ adapter: createPrismaPgAdapter(), log: [] });
  try {
    const { drained, count } = await readOnlyTransaction(prisma, async (tx) => {
      // The clock of the database: the one of this computer may be wrong. Compared there and as a
      // number, because the driver drops the zone of a time.
      const [{ drained }] = await tx.$queryRaw<{ drained: boolean }[]>`
        SELECT extract(epoch FROM now()) * 1000 >= ${drainedAt.getTime()}::float8 AS drained`;
      return {
        drained,
        count: await tx.productVariant.count({ where: { createdById: { not: null } } }),
      };
    });
    if (!drained) {
      console.error(
        'check-own-variants refused: the drain is not over yet, so a count proves nothing'
      );
      return;
    }
    console.log(`Own variants: ${count}`);
    console.log(
      'This does not prove steps 1 and 2: that the switch is off in Production and that the drain is over.'
    );
    process.exitCode = count === 0 ? 0 : 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`check-own-variants failed: ${safeErrorTag(error)}`);
  process.exitCode = 1;
});
