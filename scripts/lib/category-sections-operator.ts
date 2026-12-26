import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import {
  VERIFY_CHECKED,
  VERIFY_FAMILIES,
  VERIFY_LEGACY,
  VERIFY_PICTURES,
} from '../backup/constants.mjs';
import { readPicturePart } from '../backup/picture-calls.mjs';

/**
 * Operator guards for writing catalog sections to the production database (AGE-2039). They follow
 * the AGE-1465 wave kits: the address must be a remote PostgreSQL endpoint, the earlier import waves
 * must be confirmed by their own reports, and a fresh verified backup must be pinned as the
 * rollback point before anything connects.
 */
export class OperatorGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorGuardError';
  }
}

const need: (test: unknown, message: string) => asserts test = (test, message) => {
  if (!test) throw new OperatorGuardError(message);
};

export interface RemoteTarget {
  endpoint: string;
  port: string;
  database: string;
}

const ALLOWED_OPTIONS = new Set([
  'sslmode',
  'sslrootcert',
  'channel_binding',
  'connect_timeout',
  'schema',
  'application_name',
]);

/**
 * Accepts only a remote PostgreSQL URL (same rule as the AGE-1465 wave kits): a dotted public host
 * name, no IP literal, no local or reserved suffix, a database and a user. Returns null otherwise.
 * Neon pooler hosts are reduced to their compute endpoint so they compare with the backup role.
 */
export function parseRemoteDatabaseUrl(value: string | undefined): RemoteTarget | null {
  if (!value) return null;
  let url: URL;
  let database: string;
  try {
    url = new URL(value);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !host.includes('.') ||
    /(^|\.)(localhost|local|internal|lan|test|invalid|example|onion)$/.test(host) ||
    isIP(host.replace(/^\[|\]$/g, '')) !== 0 ||
    !/^[a-z0-9.-]+$/.test(host) ||
    !database ||
    /[\s/\\]/.test(database) ||
    !url.username ||
    url.hash ||
    [...url.searchParams.keys()].some((key) => !ALLOWED_OPTIONS.has(key)) ||
    (url.searchParams.has('schema') && url.searchParams.get('schema') !== 'public')
  ) {
    return null;
  }
  const endpoint = host.endsWith('.neon.tech') ? host.replace(/^([^.]+)-pooler\./, '$1.') : host;
  return { endpoint, port: url.port || '5432', database };
}

/** A disposable copy: loopback TCP or a Unix socket directory given as an absolute `host`. */
export function isLocalCopyUrl(value: string | undefined): boolean {
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) return false;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return false;
  const socket = url.searchParams.get('host');
  if (socket !== null && !socket.startsWith('/')) return false;
  return [...url.searchParams.keys()].every((key) => key === 'host' || key === 'sslmode');
}

export function sameRemoteTarget(a: RemoteTarget | null, b: RemoteTarget | null): boolean {
  return !!a && !!b && a.endpoint === b.endpoint && a.port === b.port && a.database === b.database;
}

export interface PriorWaveSpec {
  label: string;
  /** Kit folder prefix inside the batches root, e.g. `age-1465-nb3-wave2.`. */
  prefix: string;
  created: number;
  /** Pictures the wave uploads: the report's `uploaded` must be exactly this. */
  uploaded: number;
  manifestSha256: string;
}

/** The AGE-1465 waves that must be in the database before the sections (INV-1). */
export const AGE_1465_PRIOR_WAVES: readonly PriorWaveSpec[] = [
  {
    label: 'first wave (594)',
    prefix: 'age-1465-nb3-wave2.',
    created: 594,
    uploaded: 818,
    manifestSha256: '1fb49b3cebd7aebe94b643bfa8de309f4f01e106e44150df945b9f8d02345417',
  },
  {
    // 360 since the operator excluded text-710#1 (rye bread, an existing variant) on 2026-12-17;
    // the accepted 361-cell manifest 1cb9ab2e... is no longer valid.
    label: 'second wave (360)',
    prefix: 'age-1465-nb3-wave3.',
    created: 360,
    uploaded: 542,
    manifestSha256: '34ca81e0728df38d38f38c70f88cdca582b20a5298486b695f53e5542a6b27a4',
  },
];

export interface PriorWaveReceipt {
  label: string;
  report: string;
  sha256: string;
}

const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const isRegular = (path: string) => lstatSync(path).isFile();
const isPlainDir = (path: string) => lstatSync(path).isDirectory();
const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * The latest `apply-run.*\/import-report.json` of a wave must say result=ok, readback=true, the
 * expected created count and no conflicts, and the wave's manifest must be the accepted one. A wave
 * that is still running (lock) or was started without a matching final report is refused.
 */
export function verifyPriorWave(batchesRoot: string, spec: PriorWaveSpec): PriorWaveReceipt {
  const fail = `${spec.label}: no confirmed import report`;
  let waves: string[];
  try {
    waves = readdirSync(batchesRoot)
      .filter((name) => name.startsWith(spec.prefix))
      .sort()
      .map((name) => join(batchesRoot, name));
  } catch {
    throw new OperatorGuardError(`${fail} (batches folder is unreadable).`);
  }
  const reports: string[] = [];
  for (const wave of waves) {
    need(isPlainDir(wave), `${spec.label}: kit path is not a plain folder.`);
    need(!present(join(wave, '.apply-lock')), `${spec.label}: import is running or left a lock.`);
    for (const name of readdirSync(wave).filter((entry) => entry.startsWith('apply-run.'))) {
      const run = join(wave, name);
      need(isPlainDir(run), `${spec.label}: run path is not a plain folder.`);
      const report = join(run, 'import-report.json');
      if (present(report)) {
        need(isRegular(report), `${spec.label}: report is not a regular file.`);
        reports.push(report);
      }
    }
    const marker = join(wave, '.apply-started');
    if (present(marker)) {
      need(isRegular(marker), `${spec.label}: start marker is not a regular file.`);
      const run = readFileSync(marker, 'utf8').trim();
      const report = join(run, 'import-report.json');
      need(
        dirname(run) === wave && basename(run).startsWith('apply-run.') && reports.includes(report),
        `${spec.label}: the started import did not finish with a report.`
      );
      const waveReports = reports.filter((path) => dirname(dirname(path)) === wave);
      const latest = Math.max(...waveReports.map((path) => statSync(path).mtimeMs));
      need(
        statSync(report).mtimeMs === latest,
        `${spec.label}: start marker is not the latest report.`
      );
    }
  }
  need(reports.length > 0, `${fail}.`);
  reports.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const [latest, previous] = reports;
  need(
    !previous || statSync(previous).mtimeMs !== statSync(latest).mtimeMs,
    `${spec.label}: the latest report is ambiguous.`
  );
  const raw = readFileSync(latest);
  let receipt: Record<string, unknown>;
  try {
    receipt = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new OperatorGuardError(`${spec.label}: report is not JSON.`);
  }
  need(
    receipt.result === 'ok' &&
      receipt.readback === true &&
      receipt.created === spec.created &&
      receipt.uploaded === spec.uploaded &&
      receipt.conflicts === 0,
    `${spec.label}: latest report must have result=ok, readback=true, created=${spec.created}, uploaded=${spec.uploaded}, conflicts=0.`
  );
  const manifest = join(dirname(dirname(latest)), 'import-manifest.json');
  need(
    present(manifest) && isRegular(manifest) && sha256File(manifest) === spec.manifestSha256,
    `${spec.label}: imported manifest is not the accepted one.`
  );
  return {
    label: spec.label,
    report: latest,
    sha256: createHash('sha256').update(raw).digest('hex'),
  };
}

export function verifyPriorWaves(
  batchesRoot: string,
  specs: readonly PriorWaveSpec[] = AGE_1465_PRIOR_WAVES
): PriorWaveReceipt[] {
  return specs.map((spec) => verifyPriorWave(batchesRoot, spec));
}

export interface BackupReceipt {
  dump: string;
  meta: string;
  created_at: string;
  status_at: string;
  verify: 'ok';
  size_bytes: number;
  sha256: string;
}

const STATUS_LINE =
  /^([^\t\r\n]+)\tok\tsize=([1-9][0-9]*) verify=ok file=(clickmoji-[0-9]{8}T[0-9]{6}Z\.dump) prune=[^\r\n]+\n/;

function utc(text: string): Date {
  need(/(?:Z|\+00:00)$/.test(text), 'Backup time is not UTC.');
  const value = new Date(text);
  need(!Number.isNaN(value.getTime()), 'Backup time is invalid.');
  return value;
}

function readFrom(path: string, offset: number, length: number): string {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const size = statSync(path).size;
    need(offset >= 0 && offset <= size, 'Backup status log was truncated.');
    const buffer = Buffer.alloc(Math.min(length, size - offset));
    readSync(fd, buffer, 0, buffer.length, offset);
    return buffer.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Accepts exactly one new `ok`/`verify=ok` status line written after `offset`, for a dump created
 * after `start`, whose metadata and SHA-256 match the file (port of the wave kits'
 * apply-backup-receipt.py). Writes the receipt with exclusive create.
 */
export function createBackupReceipt(options: {
  statusFile: string;
  backupsDir: string;
  offset: number;
  start: Date;
  receiptPath: string;
  now?: Date;
}): BackupReceipt {
  need(isRegular(options.statusFile), 'Backup status log is missing.');
  const line = readFrom(options.statusFile, options.offset, 8192);
  const match = STATUS_LINE.exec(line);
  need(match && match[0] === line, 'Expected exactly one new ok/verify=ok backup status line.');
  const [, timestamp, size, name] = match;
  const dump = join(options.backupsDir, name);
  const meta = join(options.backupsDir, 'meta', `${name}.json`);
  need(
    present(dump) && isRegular(dump) && present(meta) && isRegular(meta),
    'Backup file is missing.'
  );
  const doc = JSON.parse(readFileSync(meta, 'utf8'));
  const created = utc(doc.createdAt);
  const logged = utc(timestamp);
  const now = options.now ?? new Date();
  need(
    options.start <= created && created <= logged && logged <= now,
    'Backup is not from this run.'
  );
  need(
    doc.name === name &&
      [VERIFY_PICTURES, VERIFY_FAMILIES, VERIFY_CHECKED, VERIFY_LEGACY].includes(doc.verify) &&
      doc.verifyScope === 'plaintext' &&
      doc.encrypted === false &&
      doc.sizeBytes === Number(size) &&
      statSync(dump).size === Number(size),
    'Backup metadata and verification status disagree.'
  );
  need(
    doc.verify !== VERIFY_PICTURES || readPicturePart(doc.pictureCalls, doc.counts),
    'Backup metadata lacks complete data of the picture budget.'
  );
  const sha256 = sha256File(dump);
  need(sha256 === doc.sha256, 'Backup SHA-256 mismatch.');
  const receipt: BackupReceipt = {
    dump,
    meta,
    created_at: doc.createdAt,
    status_at: timestamp,
    verify: 'ok',
    size_bytes: Number(size),
    sha256,
  };
  writeFileSync(options.receiptPath, JSON.stringify(receipt, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  return receipt;
}

/** Copies the accepted dump into `run/rollback/` so pruning of `backups/` cannot remove it. */
export function pinRollback(runDir: string, receipt: BackupReceipt): string {
  const rollback = join(runDir, 'rollback');
  mkdirSync(rollback, { mode: 0o700 });
  const pinned = join(rollback, basename(receipt.dump));
  copyFileSync(receipt.dump, pinned, fsConstants.COPYFILE_EXCL);
  copyFileSync(receipt.meta, join(rollback, 'metadata.json'), fsConstants.COPYFILE_EXCL);
  verifyRollback(runDir);
  return pinned;
}

export interface RollbackPoint {
  dump: string;
  sha256: string;
  createdAt: string;
}

/**
 * The run folder must hold a backup receipt taken after the run started and an independent copy of
 * that dump (regular file, one link, not the same inode as the source) with the receipt's size and
 * SHA-256. Without it no production connection is opened.
 */
export function verifyRollback(runDir: string): RollbackPoint {
  const receiptPath = join(runDir, 'backup-receipt.json');
  const startPath = join(runDir, 'backup-start.txt');
  need(
    present(receiptPath) && isRegular(receiptPath) && present(startPath) && isRegular(startPath),
    'No rollback copy: backup receipt is missing.'
  );
  let receipt: BackupReceipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch {
    throw new OperatorGuardError('No rollback copy: backup receipt is not JSON.');
  }
  need(
    receipt.verify === 'ok' &&
      typeof receipt.sha256 === 'string' &&
      typeof receipt.dump === 'string',
    'No rollback copy: backup receipt is incomplete.'
  );
  need(
    utc(readFileSync(startPath, 'utf8').trim()) <= utc(receipt.created_at),
    'No rollback copy: backup is older than this run.'
  );
  const pinned = join(runDir, 'rollback', basename(receipt.dump));
  need(present(pinned) && isRegular(pinned), 'No rollback copy: pinned dump is missing.');
  const pinnedStat = lstatSync(pinned);
  need(pinnedStat.nlink === 1, 'No rollback copy: pinned dump is not independent.');
  if (existsSync(receipt.dump)) {
    const source = lstatSync(receipt.dump);
    need(
      source.ino !== pinnedStat.ino || source.dev !== pinnedStat.dev,
      'No rollback copy: pinned dump is the source file.'
    );
  }
  need(
    pinnedStat.size === receipt.size_bytes && sha256File(pinned) === receipt.sha256,
    'No rollback copy: pinned dump does not match the receipt.'
  );
  return { dump: resolve(pinned), sha256: receipt.sha256, createdAt: receipt.created_at };
}
