// Shared filesystem, metadata inspection, and status-reporting primitives for verified backups.
import crypto from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { checkStatusTarget } from './config.mjs';
import {
  BACKUP_NAME_PATTERN,
  EXIT,
  MESSAGES,
  META_DIR,
  VERIFY_CHECKED,
  VERIFY_LEGACY,
  WAITING_CONFIRMATION_NOTE,
} from './constants.mjs';
import { appendStatus, formatStatusLine } from './status.mjs';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export class StepError extends Error {
  constructor(key, exit, detail = undefined) {
    super(key);
    this.key = key;
    this.exit = exit;
    this.detail = detail; // replaces the fixed text of the key
  }
}

// 20261124T120000Z: sorts chronologically and is safe in file names.
export function stamp(date) {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

export function parseStampTime(rawStamp) {
  const iso = `${rawStamp.slice(0, 4)}-${rawStamp.slice(4, 6)}-${rawStamp.slice(6, 8)}T${rawStamp.slice(9, 11)}:${rawStamp.slice(11, 13)}:${rawStamp.slice(13, 15)}Z`;
  return new Date(iso);
}

export const sha256Buffer = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const sha256File = (file) => sha256Buffer(readFileSync(file));
export const sha256Text = (text) => sha256Buffer(Buffer.from(text, 'utf8'));

export function fsyncFile(file) {
  const fd = openSync(file, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

// Creates destFile with mode 0600 from its very creation (even under a permissive umask)
// and copies sourceFile without exposing a world-readable intermediate file.
export function writePrivateCopy(sourceFile, destFile) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const srcFd = openSync(sourceFile, 'r');
  let destFd = null;
  try {
    destFd = openSync(destFile, flags, 0o600);
    if ((fstatSync(destFd).mode & 0o777) !== 0o600) {
      throw new Error('destination file permissions are not 0600');
    }
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytesRead = readSync(srcFd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        offset += writeSync(destFd, buf, offset, bytesRead - offset);
      }
    }
    fsyncSync(destFd);
  } finally {
    if (destFd !== null) closeSync(destFd);
    closeSync(srcFd);
  }
}

export function writePrivateText(destFile, text) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(destFile, flags, 0o600);
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o600) {
      throw new Error('metadata file permissions are not 0600');
    }
    const data = Buffer.from(text, 'utf8');
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function isValidCounts(counts) {
  if (typeof counts !== 'object' || counts === null || Array.isArray(counts)) return false;
  return Object.values(counts).every((value) => Number.isInteger(value) && value >= 0);
}

// Completed, accepted copies in the backup directory, by the time in their file name.
// Recognizes both unencrypted (.dump) and encrypted (.dump.age) copies and uses a single
// publication completeness model across baseline comparison, transition retention, and cleanup.
export function inspectCompletedBackup(backupDir, name, match) {
  const published = inspectPair(backupDir, name, match, `${name}.json`);
  if (published.status !== 'incomplete') return published;

  // publish() syncs this record before the dump rename and consumes it at commit.
  // Require the exact name, format, size and digest, not just a leftover filename.
  try {
    const staged = inspectPair(backupDir, name, match, `.partial-${name}.json`);
    if (staged.status === 'complete' && staged.entry.referencesChecked) {
      return { status: 'interrupted' };
    }
  } catch (error) {
    if (!(error instanceof StepError)) throw error;
  }
  throw new StepError('missingMetadata', EXIT.failed);
}

function inspectPair(backupDir, name, match, record) {
  const dumpPath = path.join(backupDir, name);
  let dumpLstat;
  try {
    dumpLstat = lstatSync(dumpPath);
  } catch {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (dumpLstat.isSymbolicLink() || !dumpLstat.isFile() || dumpLstat.nlink > 1) {
    throw new StepError('corruptBackup', EXIT.failed);
  }

  const metaPath = path.join(backupDir, META_DIR, record);
  let metaLstat;
  try {
    metaLstat = lstatSync(metaPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'incomplete' };
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (metaLstat.isSymbolicLink() || !metaLstat.isFile() || metaLstat.nlink > 1) {
    throw new StepError('corruptBackup', EXIT.failed);
  }

  let raw;
  try {
    raw = readFileSync(metaPath, 'utf8');
  } catch {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (meta.name !== undefined && meta.name !== name) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  const encrypted = Boolean(match[2]);
  if (meta.encrypted !== undefined && meta.encrypted !== encrypted) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (meta.verify === 'suspicious') {
    return { status: 'legacy-suspicious' };
  }
  const referencesChecked = meta.verify === VERIFY_CHECKED;
  if ((!referencesChecked && meta.verify !== VERIFY_LEGACY) || !isValidCounts(meta.counts)) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  // Records of the first versions may lack these two; a record with the mark names its own file.
  if (referencesChecked && (meta.name !== name || meta.encrypted !== encrypted)) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (
    !Number.isInteger(meta.sizeBytes) ||
    meta.sizeBytes <= 0 ||
    typeof meta.sha256 !== 'string' ||
    !SHA256_HEX.test(meta.sha256)
  ) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (dumpLstat.size <= 0 || dumpLstat.size !== meta.sizeBytes) {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  let actualSha256;
  try {
    actualSha256 = sha256File(dumpPath);
  } catch {
    throw new StepError('corruptBackup', EXIT.failed);
  }
  if (actualSha256 !== meta.sha256) {
    throw new StepError('corruptBackup', EXIT.failed);
  }

  return {
    status: 'complete',
    entry: {
      name,
      time: parseStampTime(match[1]),
      encrypted,
      counts: new Map(Object.entries(meta.counts)),
      referencesChecked,
      sizeBytes: meta.sizeBytes,
      sha256: actualSha256,
      databaseSha256: meta.verifyScope === 'plaintext' ? meta.databaseSha256 : undefined,
      recipientSha256:
        typeof meta.recipientSha256 === 'string' && SHA256_HEX.test(meta.recipientSha256)
          ? meta.recipientSha256
          : null,
    },
  };
}

export function inspectBackups(backupDir) {
  const entries = [];
  const interrupted = [];
  if (!existsSync(backupDir)) return { entries, interrupted };
  for (const name of readdirSync(backupDir)) {
    const match = BACKUP_NAME_PATTERN.exec(name);
    if (!match) continue;
    const inspected = inspectCompletedBackup(backupDir, name, match);
    if (inspected.status === 'complete') entries.push(inspected.entry);
    if (inspected.status === 'interrupted') interrupted.push(name);
  }
  return { entries, interrupted };
}

export function listBackups(backupDir) {
  return inspectBackups(backupDir).entries;
}

export function removeCopyWithMeta(backupDir, name) {
  rmSync(path.join(backupDir, name), { force: true });
  rmSync(path.join(backupDir, META_DIR, `${name}.json`), { force: true });
}

// Only the writer, after a complete preflight. Recheck before removing the dump first:
// another interruption leaves a partial record, never a dump without its marker.
export function cleanupIncompletePublishes(backupDir, interrupted) {
  for (const name of interrupted) {
    const match = BACKUP_NAME_PATTERN.exec(name);
    if (!match || inspectCompletedBackup(backupDir, name, match).status !== 'interrupted') {
      throw new StepError('missingMetadata', EXIT.failed);
    }
    rmSync(path.join(backupDir, name));
    rmSync(path.join(backupDir, META_DIR, `.partial-${name}.json`));
  }
}

// After publication, clean up temporaries and records left by interrupted pruning.
export function cleanupLeftovers(backupDir) {
  for (const name of readdirSync(backupDir)) {
    if (name.startsWith('.partial-')) {
      rmSync(path.join(backupDir, name), { force: true });
    }
  }
  const metaDir = path.join(backupDir, META_DIR);
  if (existsSync(metaDir)) {
    for (const name of readdirSync(metaDir)) {
      if (name.startsWith('.partial-')) {
        rmSync(path.join(metaDir, name), { force: true });
        continue;
      }
      if (name.endsWith('.json')) {
        const copyName = name.slice(0, -'.json'.length);
        if (BACKUP_NAME_PATTERN.test(copyName) && !existsSync(path.join(backupDir, copyName))) {
          rmSync(path.join(metaDir, name), { force: true });
        }
      }
    }
  }
}

function formatOkDetail(result) {
  if (result.confirmFile) {
    return `confirm-encrypted-restore file=${result.confirmFile} sha256=${result.sha256}`;
  }
  const waitingNote = result.waitingNote ?? WAITING_CONFIRMATION_NOTE;
  if (result.retained === false) {
    const kept = result.keptFile ? ` kept=${result.keptFile}` : '';
    if (result.waitingForConfirmation) {
      return `verify=${result.verify} decrypt=unconfirmed${kept} new=pruned prune=${result.pruned} (${waitingNote})`;
    }
    return `verify=${result.verify}${kept} new=pruned prune=${result.pruned}`;
  }
  if (result.waitingForConfirmation) {
    return `size=${result.sizeBytes} verify=${result.verify} decrypt=unconfirmed file=${result.name} prune=${result.pruned} (${waitingNote})`;
  }
  return `size=${result.sizeBytes} verify=${result.verify} file=${result.name} prune=${result.pruned}`;
}

// `saved` is true when the copy or confirmation state was saved, whatever happened afterwards.
// A status line that cannot be written (the path no longer qualifies, or the write fails) is
// reported as statusWritten: false.
export function report(config, now, result, saved = false, statusFailedExit = EXIT.statusFailed) {
  const when = now();
  const detailText = result.detail ?? (result.ok ? null : MESSAGES[result.key]);
  const line = result.ok
    ? formatStatusLine({
        now: when,
        outcome: 'ok',
        detail: formatOkDetail(result),
      })
    : formatStatusLine({ now: when, outcome: 'failed', detail: detailText });
  // The status path is checked again: a file may have been replaced since configuration.
  let statusWritten = true;
  try {
    checkStatusTarget(config.statusFile, config.backupDir);
    appendStatus(config.statusFile, line);
  } catch {
    statusWritten = false; // nothing is written to a path that no longer qualifies
  }
  const outcomeExit = result.ok ? EXIT.ok : result.exit;
  return {
    ...result,
    saved,
    statusWritten,
    exit: !statusWritten
      ? saved
        ? statusFailedExit
        : result.ok
          ? EXIT.failed
          : outcomeExit
      : outcomeExit,
  };
}

export function reportFailure(config, key, exit, now = () => new Date(), detail = undefined) {
  return report(config, now, { ok: false, key, exit, detail });
}

// The outcome of a run that could not take the lock. Used by the entry point, which holds no lock
// when another process does.
export function reportBusy(config, now = () => new Date()) {
  return reportFailure(config, 'busy', EXIT.busy, now);
}
