// The first step of .github/workflows/migrate-production.yml (AGE-2098). It proves that the DATABASE_URL of the
// run leads to the production database, before the copy and before any migration: a migration cannot tell where it
// runs, and add_picture_budget allows paid AI in whatever database it meets.
//
// The repository and the logs of the workflow are public. So the identity stands here only as its SHA-256, and the
// output is one fixed line: no value, address, role or error of the database. There is no way to skip this or to
// expect something else. After a lawful move of production only a PR with new readings changes the constant
// (docs/ops.md, "The proof of the production database").
import { check, readIdentity } from './lib/production-identity.mjs';

const PRODUCTION_SHA256 = 'a1c8cb3f975564f8406baabd61538a617a9dc9e59e5e1eaaec09dbfb92d69449';

process.exitCode = 1; // until the proof is there
process.removeAllListeners('warning'); // `pg` warns about modes of TLS
const { ok, line } = await check(() => readIdentity(process.env.DATABASE_URL), PRODUCTION_SHA256);
process.stdout.write(`${line}\n`, () => process.exit(ok ? 0 : 1));
