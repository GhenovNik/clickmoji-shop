// Fills the empty database of one run with the invented catalogue. Started by the command only.
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { catalogueRows } from '../../scripts/lib/shopper-journey/catalogue.mjs';

const mark = process.argv[2];
if (!/^[0-9a-f]{16}$/.test(mark ?? '')) throw new Error('The mark of the run is missing');
const database = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
try {
  // The run made this database a moment ago: anything in it means a wrong address.
  const existing = await Promise.all([database.category.count(), database.user.count()]);
  if (existing.some(Boolean)) throw new Error('The database is not empty: refusing to seed it');
  for (const data of catalogueRows(mark)) await database.category.create({ data });
} finally {
  await database.$disconnect();
}
