import { lstatSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { LocalTargetError, postgresEnv, targetArgs, withLocalTarget } from './db-target';

class RestoreError extends Error {}

function getLatestDumpFile(backupDir: string): string {
  const dumps = readdirSync(backupDir)
    .filter((name) => name.endsWith('.dump'))
    .map((name) => ({ name, stat: lstatSync(join(backupDir, name)) }))
    .filter(({ stat }) => stat.isFile())
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || (a.name < b.name ? -1 : 1));
  if (!dumps.length) throw new RestoreError('No .dump files found in backups directory');
  return dumps[0].name;
}

function runRestore(args: string[], socketDirectory: string) {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn('pg_restore', args, { stdio: 'ignore', env: postgresEnv(socketDirectory) });
    child.once('error', () => rejectPromise(new RestoreError('Could not start pg_restore')));
    child.once('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new RestoreError('pg_restore failed.'));
    });
  });
}

async function main() {
  await withLocalTarget(process.env.CLICKMOJI_LOCAL_TARGET, async (target) => {
    const backupDir = resolve(process.cwd(), 'backups');
    const fileName = process.argv[2]?.trim() || getLatestDumpFile(backupDir);
    if (fileName !== basename(fileName))
      throw new RestoreError('Specify a file name inside backups');
    const path = join(backupDir, fileName);
    if (!lstatSync(path).isFile()) throw new RestoreError('Restore requires a regular backup file');
    console.log(`Restoring from: backups/${fileName}`);

    // Without --create the archive's database name cannot override the admitted database.
    await runRestore(
      [
        ...targetArgs(target),
        '--no-password',
        '--single-transaction',
        '--exit-on-error',
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-privileges',
        '--',
        path,
      ],
      target.host
    );
    console.log(`Restore completed from backups/${fileName}`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(
      error instanceof RestoreError || error instanceof LocalTargetError
        ? error.message
        : 'Restore failed'
    );
    process.exitCode = 1;
  });
}
