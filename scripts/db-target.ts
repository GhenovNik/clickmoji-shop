import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = '/tmp';
const prefix = 'cm-local-';
const port = 5432;
const database = 'clickmoji_target';
const user = 'clickmoji_local';
const bootstrapUser = 'clickmoji_bootstrap';

export class LocalTargetError extends Error {}

export interface LocalTarget {
  host: string;
  port: number;
  database: string;
  user: string;
  ssl: false;
  options: string;
  connectionTimeoutMillis: number;
}

export function postgresEnv(socketDirectory?: string) {
  // A local PostgreSQL tool must not inherit libpq service, host-address or connection settings.
  return {
    PATH: process.env.PATH,
    NODE_ENV: process.env.NODE_ENV,
    LC_ALL: 'C',
    // The fresh private socket directory prevents libpq from reading the user's password file.
    PGPASSFILE: socketDirectory ? join(socketDirectory, 'pgpass') : undefined,
    PGCONNECT_TIMEOUT: '5',
  };
}

function tool(command: string, args: string[], socketDirectory?: string): string {
  const result = spawnSync(command, args, {
    env: postgresEnv(socketDirectory),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (result.status !== 0)
    throw new LocalTargetError(`Local PostgreSQL command failed: ${command}`);
  return result.stdout?.trim() ?? '';
}

export function targetArgs(target: LocalTarget): string[] {
  return ['-h', target.host, '-p', String(target.port), '-U', target.user, '-d', target.database];
}

function requirePrivate(path: string, kind: 'directory' | 'file' | 'socket') {
  const stat = lstatSync(path);
  const matches = {
    directory: stat.isDirectory(),
    file: stat.isFile(),
    socket: stat.isSocket(),
  };
  if (!matches[kind] || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new LocalTargetError('Local target files are not private or have the wrong owner');
  }
}

function systemIdentifier(data: string): string {
  const info = tool('pg_controldata', [data]);
  const identifier = info.match(/^Database system identifier:\s+(\d+)$/m)?.[1];
  if (!identifier) throw new LocalTargetError('Could not verify the local cluster identity');
  return identifier;
}

function databaseOid(target: LocalTarget): string {
  const oid = tool(
    'psql',
    [
      ...targetArgs({ ...target, database: 'postgres' }),
      '-XAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `SELECT oid FROM pg_database WHERE datname = '${database}'`,
    ],
    target.host
  );
  if (!/^\d+$/.test(oid))
    throw new LocalTargetError('Could not verify the local database identity');
  return oid;
}

async function launch<T>(
  directory: string,
  operation: (target: LocalTarget) => Promise<T>,
  initializing = false
): Promise<T> {
  const data = join(directory, 'data');
  requirePrivate(directory, 'directory');
  requirePrivate(data, 'directory');
  const lock = join(directory, 'operation');
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new LocalTargetError(
        'Local target is already in use or needs recovery. See docs/ops.md.'
      );
    }
    throw error;
  }
  try {
    if (existsSync(join(data, 'postmaster.pid'))) {
      throw new LocalTargetError('Local target is already running or needs recovery');
    }
    // A different invocation cannot reuse this socket. PostgreSQL listens on this socket only.
    const host = mkdtempSync(join(lock, 'socket-'));
    const target: LocalTarget = {
      host,
      port,
      database,
      user,
      ssl: false,
      options: '-c search_path=public',
      connectionTimeoutMillis: 5_000,
    };
    const ctl = ['-D', data, '-w', '-t', '15'];
    const hba = join(lock, 'pg_hba.conf');
    writeFileSync(
      hba,
      initializing
        ? `local all ${bootstrapUser} trust\n`
        : `local ${database},postgres ${user} trust\n`,
      { mode: 0o600, flag: 'wx' }
    );
    try {
      tool('pg_ctl', [
        ...ctl,
        '-l',
        join(lock, 'postgres.log'),
        '-o',
        `-h '' -k ${host} -p ${port} -c data_directory=${data} -c hba_file=${hba} -c unix_socket_permissions=0700`,
        'start',
      ]);
      requirePrivate(join(host, `.s.PGSQL.${port}`), 'socket');
      return await operation(target);
    } finally {
      if (existsSync(join(data, 'postmaster.pid'))) {
        tool('pg_ctl', [...ctl, '-m', 'fast', 'stop']);
      }
      rmdirSync(host);
      // PostgreSQL diagnostics may contain SQL values. Keep them private and discard them.
      rmSync(join(lock, 'postgres.log'), { force: true });
      rmSync(hba, { force: true });
    }
  } finally {
    rmdirSync(lock);
  }
}

export async function withLocalTarget<T>(
  id: string | undefined,
  operation: (target: LocalTarget) => Promise<T>
): Promise<T> {
  if (!id || !/^cm-local-[a-zA-Z0-9]{6}$/.test(id)) {
    throw new LocalTargetError(
      'Set CLICKMOJI_LOCAL_TARGET to an ID issued by scripts/db-target.ts init'
    );
  }
  const directory = join(root, id);
  const stamp = join(directory, 'identity');
  requirePrivate(directory, 'directory');
  requirePrivate(stamp, 'file');
  requirePrivate(join(directory, 'data'), 'directory');
  const [system, oid, ...rest] = readFileSync(stamp, 'utf8').trim().split(' ');
  if (
    rest.length ||
    !/^\d+$/.test(system) ||
    !/^\d+$/.test(oid) ||
    systemIdentifier(join(directory, 'data')) !== system
  ) {
    throw new LocalTargetError('Local target cluster identity does not match');
  }
  return launch(directory, async (target) => {
    if (databaseOid(target) !== oid) {
      throw new LocalTargetError('Local target database identity does not match');
    }
    return operation(target);
  });
}

async function initialize() {
  const directory = mkdtempSync(join(root, prefix));
  const data = join(directory, 'data');
  tool('initdb', [
    '-D',
    data,
    '-U',
    bootstrapUser,
    '--no-locale',
    '--encoding=UTF8',
    '--auth-local=trust',
    '--auth-host=reject',
  ]);
  const system = systemIdentifier(data);
  await launch(
    directory,
    async (target) => {
      const admin = { ...target, user: bootstrapUser, database: 'postgres' };
      tool(
        'psql',
        [
          ...targetArgs(admin),
          '-X',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          `CREATE ROLE ${user} LOGIN`,
          '-c',
          `CREATE DATABASE ${database} OWNER ${user}`,
        ],
        target.host
      );
      writeFileSync(
        join(directory, 'identity'),
        `${system} ${databaseOid({ ...target, user: bootstrapUser })}\n`,
        {
          flag: 'wx',
          mode: 0o600,
        }
      );
    },
    true
  );
  console.log(basename(directory));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'init' && args.length === 0) {
    await initialize();
  } else if (command === 'psql') {
    await withLocalTarget(process.env.CLICKMOJI_LOCAL_TARGET, async (target) => {
      // psql is an operator tool. Its switches and SQL are trusted in the same way as the operator.
      const result = spawnSync('psql', ['-X', ...targetArgs(target), ...args], {
        env: postgresEnv(target.host),
        stdio: 'inherit',
      });
      if (result.status !== 0) throw new LocalTargetError('Local psql failed');
    });
  } else {
    throw new LocalTargetError('Usage: tsx scripts/db-target.ts init | psql [psql options]');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof LocalTargetError ? error.message : 'Local target setup failed');
    process.exitCode = 1;
  });
}
