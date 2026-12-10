import 'dotenv/config';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { LIBPQ_ENV_NAMES, libpqEnv } from './backup/config.mjs';
import { POSTGRES_DOCKER_IMAGE } from './postgres-docker-image';

function timestamp() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${y}${m}${d}-${hh}${mm}${ss}`;
}

function runBackup(args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    // PostgreSQL errors can contain connection settings or database values.
    const child = spawn('docker', args, { stdio: 'ignore', env });
    child.once('error', rejectPromise);
    child.once('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error('pg_dump failed'));
    });
  });
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set. Set it to the backup source connection URL.');
    process.exitCode = 1;
    return;
  }
  const postgres = libpqEnv(databaseUrl);
  const customName = process.argv[2]?.trim();
  const backupDir = resolve(process.cwd(), 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const fileName = customName
    ? `${customName.replace(/[^a-zA-Z0-9-_]/g, '_')}.dump`
    : `clickmoji-${timestamp()}.dump`;
  const partial = `${fileName}.${randomUUID()}.partial`;
  const args = [
    'run',
    '--rm',
    '--log-driver',
    'none',
    ...LIBPQ_ENV_NAMES.filter((name) => Object.hasOwn(postgres, name)).flatMap((name) => [
      '-e',
      name,
    ]),
    '--mount',
    `type=bind,source=${backupDir},target=/backups`,
    POSTGRES_DOCKER_IMAGE,
    'pg_dump',
    '--no-password',
    '-Fc',
    '-f',
    `/backups/${partial}`,
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, ...postgres };
  delete env.DATABASE_URL;
  try {
    await runBackup(args, env);
    renameSync(resolve(backupDir, partial), resolve(backupDir, fileName));
  } finally {
    rmSync(resolve(backupDir, partial), { force: true });
  }
  console.log(`Backup created: backups/${fileName}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error('Backup failed. Verify DATABASE_URL, Docker and the backup destination.');
    process.exitCode = 1;
  });
}
