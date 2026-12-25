// The start of the check of families, and the rule that it is never left again (AGE-2097, FR-5). The
// rules for people are in docs/ops.md, "The check of families in the backup".
//
// The check has started when a copy with the mark VERIFY_FAMILIES exists, or when the state file does:
// the file is written right after the first such copy, so losing the copies does not lose the start.
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeAtomicMetaJson } from './confirm.mjs';
import { EXIT, FAMILY_STATE_NAME, META_DIR } from './constants.mjs';
import { compareNewest } from './retention.mjs';
import { StepError } from './storage.mjs';

const STATE_VERSION = 1;

export const familyStatePaths = (backupDir) => ({
  stateFile: path.join(backupDir, META_DIR, FAMILY_STATE_NAME),
  partialFile: path.join(backupDir, META_DIR, `.partial-${FAMILY_STATE_NAME}`),
});

// True when the file is there, false when it is absent. Anything else than exactly the version that
// this code writes stops the run.
export function hasFamilyState(backupDir) {
  const { stateFile } = familyStatePaths(backupDir);
  let text;
  try {
    const stat = lstatSync(stateFile);
    if (!stat.isFile() || stat.nlink > 1) throw new Error('not a plain file');
    text = readFileSync(stateFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new StepError('familyState', EXIT.failed);
  }
  if (text !== JSON.stringify({ version: STATE_VERSION })) {
    throw new StepError('familyState', EXIT.failed);
  }
  return true;
}

export function writeFamilyState(files) {
  const { stateFile, partialFile } = familyStatePaths(files.backupDir);
  writeAtomicMetaJson(files, stateFile, partialFile, { version: STATE_VERSION }, 'familyState');
}

// `entries` are the complete copies. Null: the check has not started. Otherwise the families of the
// newest copy, which must have the mark, and whether the state file has still to be written.
export function familyBaseline(backupDir, entries) {
  const recorded = hasFamilyState(backupDir);
  if (!recorded && !entries.some((entry) => entry.families)) return null;
  const [newest] = [...entries].sort(compareNewest);
  if (!newest?.families) throw new StepError('familyProtection', EXIT.failed);
  return { families: newest.families, recorded };
}
