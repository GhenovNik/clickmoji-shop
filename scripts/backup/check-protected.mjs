#!/usr/bin/env node
// Says whether the copies are protected from code that does not check the photo references. It is the
// condition for the release of the upload of photos (docs/ops.md). It only reads.
//   BACKUP_DIR=... BACKUP_STATUS_FILE=... node scripts/backup/check-protected.mjs
// Prints "PROTECTED: <copy>" and exits 0 when all of this is true, else "NOT PROTECTED: <why>" and 1:
//   - the directory is the one the job writes to, and the barrier against earlier versions stands;
//   - every copy passes the integrity check of the job (the file itself, its size and SHA-256);
//   - the newest copy has the mark of checked references;
//   - the last line of the status file is the success of the run that made this very copy.
// It takes no lock: do not run it during a backup. It needs no database address and no key.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfirmConfig } from './config.mjs';
import { MESSAGES } from './constants.mjs';
import { verifyBackupDirGitIgnored } from './git.mjs';
import { barrierStands } from './lock.mjs';
import { listBackups, StepError } from './storage.mjs';

// The line of a run whose copy was published and kept, and which finished the rotation.
const OK_LINE =
  /^[^\t]+\tok\tsize=(\d+) verify=ok (?:decrypt=unconfirmed )?file=(\S+) prune=ok(?: \([^()]*\))?$/;

// The name of the protected copy, or an Error that says what is wrong.
export function protectedCopy(env = process.env) {
  const config = loadConfirmConfig(env);
  const place = verifyBackupDirGitIgnored({
    backupDir: config.backupDir,
    gitBin: config.gitBin,
    env,
    timeoutMs: config.dockerTimeoutMs,
  });
  if (!place.ok) throw new StepError(place.key);
  if (!barrierStands(config.backupDir)) throw new StepError('barrier');

  const [newest] = listBackups(config.backupDir).sort((a, b) => b.time - a.time);
  if (!newest) throw new ConfigError('нет ни одной целой копии');
  if (!newest.referencesChecked) throw new ConfigError('у последней копии нет отметки');

  const lines = readFileSync(config.statusFile, 'utf8').split('\n');
  const complete = lines.pop() === ''; // the text after the last line break
  const match = complete ? OK_LINE.exec(lines.at(-1) ?? '') : null;
  if (!match || match[2] !== newest.name || Number(match[1]) !== newest.sizeBytes) {
    throw new ConfigError('последняя строка статуса не об успехе этой копии');
  }
  return newest.name;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`PROTECTED: ${protectedCopy()}\n`);
  } catch (error) {
    // Only fixed texts: another error may carry a path or a part of a file.
    const why =
      error instanceof ConfigError
        ? error.message
        : (MESSAGES[error instanceof StepError ? error.key : ''] ?? 'не удалось проверить');
    process.stdout.write(`NOT PROTECTED: ${why}\n`);
    process.exitCode = 1;
  }
}
