import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { safeErrorTag } from '../src/lib/services/catalog-image-http';
import {
  formatMissingPictures,
  readMissingPictures,
} from '../src/lib/services/missing-pictures-report';

// Lists shared products and variants without an own picture. Reads only, in a READ ONLY
// transaction. DATABASE_URL is read strictly from process.env (never from .env), and neither the
// address nor a driver message that may contain it is ever printed.

const USAGE = [
  'Usage: DATABASE_URL=... npm run --silent report:missing-pictures [> report.md]',
  '',
  'Prints totals and a list by category in Markdown. Exit code 1: the report is incomplete.',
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
    console.error('missing-pictures-report failed: MISSING_DATABASE_URL');
    process.exitCode = 1;
    return;
  }
  const prisma = new PrismaClient({ adapter: createPrismaPgAdapter(), log: [] });
  try {
    // Nothing is printed before everything has been read.
    console.log(formatMissingPictures(await readMissingPictures(prisma)));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`missing-pictures-report failed: ${safeErrorTag(error)}`);
  process.exitCode = 1;
});
