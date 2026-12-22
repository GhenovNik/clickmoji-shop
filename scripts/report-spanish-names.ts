import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { safeErrorTag } from '../src/lib/services/catalog-image-http';
import { formatSpanishNames, readSpanishNames } from '../src/lib/services/spanish-names-report';

// Counts catalogue names without a Spanish one (AGE-2095). Reads only, in a READ ONLY transaction. DATABASE_URL is read strictly from process.env (never from .env), and neither the
// address nor a driver message that may contain it is ever printed.

const USAGE = [
  'Usage: DATABASE_URL=... npm run --silent report:spanish-names',
  '',
  'Prints a Markdown table of numbers, no names. Exit code 1: nothing was counted.',
  '',
  'Options:',
  '  -h, --help   Show this help message',
].join('\n');

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  if (args.length > 0) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (!process.env.DATABASE_URL?.trim()) {
    console.error('spanish-names-report failed: MISSING_DATABASE_URL');
    process.exitCode = 1;
    return;
  }
  const prisma = new PrismaClient({ adapter: createPrismaPgAdapter(), log: [] });
  try {
    // Nothing is printed before everything has been read.
    console.log(formatSpanishNames(await readSpanishNames(prisma)));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`spanish-names-report failed: ${safeErrorTag(error)}`);
  process.exitCode = 1;
});
