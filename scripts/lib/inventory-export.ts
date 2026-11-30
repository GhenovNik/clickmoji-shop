import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { assertPathOutsideRepo, TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';

// Safe write of the catalogue inventory export (AGE-1465 #28).
//
// Trust model. The export is written into a folder the operator chooses and trusts: it must already
// exist, belong to the user who runs the command, be writable by that user only (no group or other
// write bit), and be reached by a real path with no link in it. Every folder above it must also be
// owned by root or the user and must not be writable by group or others (a sticky, root-owned folder
// such as /tmp is accepted). The file must not exist yet, and it is never replaced. The folder must lie
// outside the repository. The guard protects against a mistaken or stale --out (an existing file, a
// link, a folder shared with others, a path into the checkout). It does not defend against another
// process running as the same user that swaps the folder for a link in the short window between the
// check and the link call; the link call and the re-check after it detect such a swap and remove what
// they placed. That window is an accepted limit.
//
// Write path. The file is written as a new temporary file created exclusively (O_EXCL, O_NOFOLLOW,
// mode 0600), flushed, and then hard-linked to the final name. A hard link refuses an existing name
// (EEXIST), so the export never replaces a file and never follows a link at the destination. The temporary
// file is removed on every failure path, and the original error is the one that is thrown.

export class ExportRefused extends Error {}

const EXPORT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

export type ExportOptions = {
  // The user the folder must belong to. Defaults to the current user.
  uid?: number;
  // The repository the export must stay out of. Defaults to this checkout.
  repoRoot?: string;
};

/**
 * Checks the destination before anything is read from the database or written. Returns the absolute
 * destination path. Every refusal is an ExportRefused with a message that names no secret.
 */
export function prepareExportTarget(outPath: string, options: ExportOptions = {}): string {
  const dest = resolve(outPath);
  const name = basename(dest);
  if (!EXPORT_NAME.test(name)) {
    throw new ExportRefused('the export must be a plain *.json file name (no leading dot)');
  }
  const dir = dirname(dest);
  let folder;
  try {
    folder = lstatSync(dir);
  } catch {
    throw new ExportRefused('the output folder must already exist');
  }
  if (!folder.isDirectory()) {
    throw new ExportRefused('the output folder is not a real folder (a link or a file)');
  }
  if (realpathSync(dir) !== dir) {
    throw new ExportRefused('the output folder path must not pass through a link');
  }
  const uid = options.uid ?? process.getuid?.();
  if (uid !== undefined && folder.uid !== uid) {
    throw new ExportRefused('the output folder must belong to the user who runs the export');
  }
  if ((folder.mode & 0o022) !== 0) {
    throw new ExportRefused(
      'the output folder is writable by group or others; use a private folder'
    );
  }
  assertTrustedAncestors(dir, uid);
  try {
    assertPathOutsideRepo(dest, options.repoRoot ?? TOOL_REPO_ROOT);
  } catch {
    throw new ExportRefused('the export must be written outside the repository');
  }
  if (lstatSync(dest, { throwIfNoEntry: false })) {
    throw new ExportRefused(
      'the export file already exists and is never overwritten; choose a new name'
    );
  }
  return dest;
}

// Every folder above the output folder: another user with rename rights in one of them could replace a
// path component, even when the leaf folder itself is private. Root-owned sticky folders are accepted.
function assertTrustedAncestors(dir: string, uid: number | undefined): void {
  const refuse = () =>
    new ExportRefused('a folder above the output folder is not private; choose another folder');
  let current = dirname(dir);
  for (;;) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      throw refuse();
    }
    if (!stat.isDirectory()) throw refuse();
    const stickyRoot = (stat.mode & 0o1000) !== 0 && stat.uid === 0;
    if ((stat.mode & 0o022) !== 0 && !stickyRoot) throw refuse();
    if (stat.uid !== 0 && uid !== undefined && stat.uid !== uid) throw refuse();
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

// A single write call may store fewer bytes than asked for without throwing; loop until all bytes are in.
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error('the export write made no progress');
    offset += written;
  }
}

/**
 * Writes `content` to the destination once, without replacing anything. The checks of
 * prepareExportTarget run again here, right before the write.
 */
export function writeExportNoOverwrite(
  outPath: string,
  content: string,
  options: ExportOptions = {}
): string {
  const dest = prepareExportTarget(outPath, options);
  const dir = dirname(dest);
  const uid = options.uid ?? process.getuid?.();
  const folderBefore = lstatSync(dir);
  const temp = `${dir}/.${basename(dest)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;

  let fd: number | undefined;
  let ours: ReturnType<typeof fstatSync>;
  try {
    fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    writeAll(fd, Buffer.from(content, 'utf8'));
    fsyncSync(fd);
    ours = fstatSync(fd);
    closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) closeSyncQuietly(fd);
    removeQuietly(temp);
    throw error;
  }

  try {
    linkSync(temp, dest);
  } catch (error) {
    removeQuietly(temp);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ExportRefused(
        'the export file already exists and is never overwritten; choose a new name'
      );
    }
    throw error;
  }
  try {
    const placed = lstatSync(dest);
    const folderNow = lstatSync(dir);
    if (
      placed.dev !== ours.dev ||
      placed.ino !== ours.ino ||
      realpathSync(dir) !== dir ||
      (uid !== undefined && folderNow.uid !== uid) ||
      folderNow.dev !== folderBefore.dev ||
      folderNow.ino !== folderBefore.ino
    ) {
      throw new ExportRefused('the output folder changed during the write');
    }
  } catch (error) {
    try {
      const placed = lstatSync(dest, { throwIfNoEntry: false });
      if (placed?.dev === ours.dev && placed.ino === ours.ino) unlinkSync(dest);
    } catch {
      // Preserve the export failure even if the destination can no longer be removed.
    }
    throw error;
  } finally {
    removeQuietly(temp);
  }
  return dest;
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Cleanup cannot change the outcome of a verified publish or hide its original failure.
  }
}

function closeSyncQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // The original write error is the one reported; a failed close adds nothing to it.
  }
}
