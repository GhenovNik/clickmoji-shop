import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { assertPathOutsideRepo, TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';

// Safe write of the catalogue inventory export (AGE-1465 #28).
//
// Trust model. The export is written into a folder the operator chooses and trusts: it must already
// exist, belong to the user who runs the command, be writable by that user only (no group or other
// write bit), and be reached by a real path with no link in it. The file must not exist yet, and it
// is never replaced. The folder must lie outside the repository. The guard protects against a
// mistaken or stale --out (an existing file, a link, a folder shared with others, a path into the
// checkout). It does not defend against another process running as the same user that swaps the
// folder for a link in the short window between the check and the link call; the link call and the
// re-check after it detect such a swap and remove what they placed. That window is an accepted limit.
//
// Write path. The file is written as a new temporary file created exclusively (O_EXCL, O_NOFOLLOW,
// mode 0600), flushed, and then hard-linked to the final name. A hard link refuses an existing name
// (EEXIST), so the export never replaces a file and never follows a link at the destination.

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
  const temp = `${dir}/.${basename(dest)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  );
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  try {
    linkSync(temp, dest);
  } catch (error) {
    unlinkSync(temp);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ExportRefused(
        'the export file already exists and is never overwritten; choose a new name'
      );
    }
    throw error;
  }
  // The re-check after the link: the folder must still be the checked one, and the new name must be
  // the file this call wrote. Otherwise the entry we placed is removed, and nothing is reported as written.
  const placed = lstatSync(dest);
  const ours = lstatSync(temp);
  unlinkSync(temp);
  const sameFile = placed.dev === ours.dev && placed.ino === ours.ino;
  const folderHeld = (() => {
    try {
      return realpathSync(dir) === dir && (uid === undefined || lstatSync(dir).uid === uid);
    } catch {
      return false;
    }
  })();
  if (!sameFile || !folderHeld) {
    if (sameFile) unlinkSync(dest);
    throw new ExportRefused('the output folder changed during the write; the export was removed');
  }
  return dest;
}
