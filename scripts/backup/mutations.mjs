// One writer's inventory. Advance it only by the exact operation that succeeded:
// taking a new baseline from disk could silently accept a lost pair or a changed record.
import { lstatSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { EXIT, META_DIR } from './constants.mjs';
import { barrierStands } from './lock.mjs';
import { inspectBackups, sha256Text, StepError } from './storage.mjs';

export function guardedFiles(backupDir, lock, records) {
  const expected = new Map(records);

  // inspectBackups revalidates every dump against its record; the record hashes also pin
  // membership and publication state.
  function verify() {
    if (!lock.held()) throw new StepError('busy', EXIT.busy);
    if (!barrierStands(backupDir)) throw new StepError('barrier', EXIT.failed);
    try {
      const current = inspectBackups(backupDir).records;
      if (current.size !== expected.size) throw new StepError('corruptBackup', EXIT.failed);
      for (const [record, hash] of expected) {
        if (current.get(record) !== hash) throw new StepError('corruptBackup', EXIT.failed);
      }
    } catch (error) {
      if (error instanceof StepError) throw error;
      throw new StepError('corruptBackup', EXIT.failed);
    }
  }

  // Each call covers exactly one unlink or rename.
  function change(operation) {
    verify();
    operation();
  }

  function remove(file) {
    if (lstatSync(file, { throwIfNoEntry: false })) change(() => rmSync(file));
  }

  return {
    backupDir,
    // A run may report success only on the state this last check has seen.
    verify,
    remove,
    rename(from, to) {
      change(() => renameSync(from, to));
    },
    // Pruning, recovery and rollback all remove the dump first. If killed, the
    // remaining record can be cleaned up without an unmarked dump ever appearing.
    removeCopyWithMeta(name, { interrupted = false } = {}) {
      const record = interrupted ? `.partial-${name}.json` : `${name}.json`;
      if (!expected.has(record)) throw new StepError('missingMetadata', EXIT.failed);
      change(() => rmSync(path.join(backupDir, name)));
      expected.delete(record);
      remove(path.join(backupDir, META_DIR, record));
    },
    publishDump(from, to, partialMeta, text) {
      change(() => renameSync(from, to));
      expected.set(path.basename(partialMeta), sha256Text(text));
    },
    publishRecord(from, to) {
      change(() => renameSync(from, to));
      expected.set(path.basename(to), expected.get(path.basename(from)));
      expected.delete(path.basename(from));
    },
  };
}
