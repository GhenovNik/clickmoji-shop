import { OperatorError } from '../src/lib/operator-error';
import { openDatabase, runDatabaseScript } from './lib/database-script';
import {
  applyHostBackfill,
  planHostBackfill,
  revertHostBackfill,
} from './lib/uploadthing-host-backfill';

const usage = `Usage: DATABASE_URL=... npx tsx scripts/uploadthing-host-backfill.ts
  (no arguments)           Dry run: counts, unknowns, collisions and unavailable keys
  --apply --backup FILE    Check each image with HEAD, then write and verify in one transaction
  --revert FILE            Restore only if every new value is still in place
A picture already deleted on both hosts does not stop --apply: its key is listed in "gone".
Use a new backup file outside any checkout. The file alone does not prove a commit.
Revert only after confirming successful "committed" output for this run and database.
legacyPictureRefs includes nonPlainLegacy pictures even when planned is zero.
legacyEmojiRefs counts the old host in emoji separately. foreign counts other hosts.
Counts for emoji are informational only; localizedImages includes all its locale counts.`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return;
  }
  const apply = args.length === 3 && args[0] === '--apply' && args[1] === '--backup';
  const revert = args.length === 2 && args[0] === '--revert';
  const file = args.at(-1);
  if (args.length && (!(apply || revert) || !file?.trim() || file.startsWith('-'))) {
    throw new OperatorError(usage);
  }
  if (!process.env.DATABASE_URL?.trim()) throw new OperatorError('DATABASE_URL is not set');
  const db = await openDatabase();
  if (revert) {
    const restored = await revertHostBackfill(db, file!);
    console.log(JSON.stringify({ restored }));
    return;
  }
  const plan = await planHostBackfill(db);
  const { changes, activeKeys: _activeKeys, ...report } = plan;
  console.log(JSON.stringify({ ...report, planned: changes.length }));
  if (apply) {
    const { gone } = await applyHostBackfill(db, plan, file!);
    console.log(JSON.stringify({ committed: changes.length, gone }));
  }
}

void runDatabaseScript('uploadthing-host-backfill failed:', main);
