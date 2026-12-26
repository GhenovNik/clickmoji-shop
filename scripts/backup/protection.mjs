// The start of a check that compares every copy with the one before it, and the rule that such a check
// is never left again: the families (AGE-2097, FR-5) and the picture budget (AGE-2098, FR-20). The
// rules for people are in docs/ops.md, "The check of families in the backup" and "The check of the
// picture budget in the backup".
//
// A check has started when a copy with its mark exists, or when its state file does: the file is
// written right after the first such copy, so losing the copies does not lose the start.
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeAtomicMetaJson } from './confirm.mjs';
import { EXIT, FAMILY_STATE_NAME, META_DIR, PICTURE_STATE_NAME } from './constants.mjs';
import { allowsStart, ATTEMPTS_TABLE, SAVED_TABLE } from './picture-calls.mjs';
import { compareNewest } from './retention.mjs';
import { StepError } from './storage.mjs';

const STATE = JSON.stringify({ version: 1 });

// `part` is the field of a copy (storage.mjs) that is null without the mark; `unmarked` and `damaged`
// are the messages.
export const FAMILY_CHECK = Object.freeze({
  stateName: FAMILY_STATE_NAME,
  part: 'families',
  unmarked: 'familyProtection',
  damaged: 'familyState',
});
export const PICTURE_CHECK = Object.freeze({
  stateName: PICTURE_STATE_NAME,
  part: 'pictureCalls',
  unmarked: 'pictureProtection',
  damaged: 'pictureState',
});

// True when the state file is there, false when it is absent. Anything else than exactly the version
// that this code writes stops the run.
export function hasState(backupDir, check) {
  const stateFile = path.join(backupDir, META_DIR, check.stateName);
  let text;
  try {
    const stat = lstatSync(stateFile);
    if (!stat.isFile() || stat.nlink > 1) throw new Error('not a plain file');
    text = readFileSync(stateFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new StepError(check.damaged, EXIT.failed);
  }
  if (text !== STATE) throw new StepError(check.damaged, EXIT.failed);
  return true;
}

export function writeState(files, check) {
  const metaDir = path.join(files.backupDir, META_DIR);
  writeAtomicMetaJson(
    files,
    path.join(metaDir, check.stateName),
    path.join(metaDir, `.partial-${check.stateName}`),
    JSON.parse(STATE),
    check.damaged
  );
}

// `entries` are the complete copies. Null: the check has not started. Otherwise the part of the newest
// copy, which must have the mark, and whether the state file has still to be written.
export function checkBaseline(backupDir, entries, check) {
  const recorded = hasState(backupDir, check);
  if (!recorded && !entries.some((entry) => entry[check.part])) return null;
  const [newest] = [...entries].sort(compareNewest);
  if (!newest?.[check.part]) throw new StepError(check.unmarked, EXIT.failed);
  return { newest, entries: newest[check.part], recorded };
}

// As above, for the picture budget. A run stopped between its publication and the state file leaves a
// marked copy without any row, because only an empty database starts the check. Every later run writes
// the file first. So a marked copy with rows and no file means that somebody removed the file.
// Before the start no copy without the mark may show anything that a start would forget.
export function pictureBaseline(backupDir, entries) {
  const baseline = checkBaseline(backupDir, entries, PICTURE_CHECK);
  if (!baseline && !entries.every(({ counts }) => allowsStart(counts))) {
    throw new StepError('pictureEarlier', EXIT.failed);
  }
  if (baseline && !baseline.recorded) {
    const { counts } = baseline.newest;
    const rows = baseline.entries.length + counts.get(ATTEMPTS_TABLE) + counts.get(SAVED_TABLE);
    if (rows > 0) throw new StepError('pictureStateLost', EXIT.failed);
  }
  return baseline;
}
