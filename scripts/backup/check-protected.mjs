#!/usr/bin/env node
// Says whether the copies are protected: the photo references, the families and the picture budget are
// checked, and no code that does not check them can work here. It is a condition for switching the
// family lists on and for the accounting of picture calls (docs/ops.md, "The check of families in the
// backup" and "The check of the picture budget in the backup"). It only reads.
//   BACKUP_DIR=... BACKUP_STATUS_FILE=... node scripts/backup/check-protected.mjs
// Prints "PROTECTED: <newest copy>; …" and exits 0 when all of this is true, else "NOT PROTECTED: <why>"
// and exits 1:
//   - the directory is the one the job writes to, and all three barriers against earlier versions stand;
//   - every copy has its file and its record, and passes the integrity check of the job (the file
//     itself, its size and SHA-256); nothing is left of an interrupted publication, and there is no
//     unknown file among the records. Files beside the copies with other names are not looked at;
//   - the newest copy has the mark of the checked picture budget, which also says that the families are
//     checked, with complete data of both, and the two state files say that the checks have started. An
//     older copy may be from the code before the mark; the output
//     says how many copies were checked and how many of them have it;
//   - the last line of the status file is the success of the run that made this very copy.
// It takes no lock: do not run it during a backup. It needs no database address and no key.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfirmConfig } from './config.mjs';
import {
  BACKUP_NAME_PATTERN,
  CONFIRMED_RECIPIENT_STATE_NAME,
  ENCRYPTED_CONFIRM_STATE_NAME,
  FAMILY_STATE_NAME,
  MESSAGES,
  META_DIR,
  PICTURE_STATE_NAME,
} from './constants.mjs';
import { verifyBackupDirGitIgnored } from './git.mjs';
import { barrierStands } from './lock.mjs';
import { FAMILY_CHECK, hasState, PICTURE_CHECK } from './protection.mjs';
import { compareNewest } from './retention.mjs';
import { inspectCompletedBackup, StepError } from './storage.mjs';

// The line of a run whose copy was published and kept, and which finished the rotation.
const OK_LINE =
  /^[^\t]+\tok\tsize=(\d+) verify=ok (?:decrypt=unconfirmed )?file=(\S+) prune=ok(?: \([^()]*\))?$/;

const STATE_FILES = [
  ENCRYPTED_CONFIRM_STATE_NAME,
  CONFIRMED_RECIPIENT_STATE_NAME,
  FAMILY_STATE_NAME,
  PICTURE_STATE_NAME,
];

// Unlike the writer, this check must also report interrupted publications, suspicious
// copies, and records left by interrupted pruning. It never repairs any of them.
function completeCopies(backupDir) {
  const files = readdirSync(backupDir);
  let records;
  try {
    records = readdirSync(path.join(backupDir, META_DIR));
  } catch {
    throw new ConfigError('каталог meta отсутствует или не читается');
  }
  const names = new Set(files.filter((name) => BACKUP_NAME_PATTERN.test(name)));
  const copies = [...names].map((name) => {
    const { status, entry } = inspectCompletedBackup(
      backupDir,
      name,
      BACKUP_NAME_PATTERN.exec(name)
    );
    if (status === 'interrupted') throw new ConfigError('прервана публикация до записи метаданных');
    if (!records.includes(`${name}.json`)) throw new StepError('missingMetadata');
    if (status === 'legacy-suspicious') throw new ConfigError('есть копия с отметкой suspicious');
    if (status !== 'complete') throw new StepError('corruptBackup');
    return entry;
  });
  if ([...files, ...records].some((name) => name.startsWith('.partial-'))) {
    throw new ConfigError('остались файлы прерванной публикации (.partial-…)');
  }
  for (const record of records) {
    if (STATE_FILES.includes(record)) continue;
    const name = record.endsWith('.json') ? record.slice(0, -'.json'.length) : '';
    if (!BACKUP_NAME_PATTERN.test(name)) {
      throw new ConfigError('в каталоге meta есть посторонний файл');
    }
    if (!names.has(name)) throw new ConfigError('есть метаданные, но нет файла копии');
  }
  return copies;
}

// The newest copy and the numbers for the output, or an Error that says what is wrong.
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

  const copies = completeCopies(config.backupDir).sort(compareNewest);
  const [newest] = copies;
  if (!newest) throw new ConfigError('нет ни одной целой копии');
  if (!newest.families) throw new ConfigError('у последней копии нет отметки о сверке семей');
  if (!newest.pictureCalls) {
    throw new ConfigError('у последней копии нет отметки о проверке учёта картинок');
  }
  if (!hasState(config.backupDir, FAMILY_CHECK)) {
    throw new ConfigError('нет файла meta/.family-protection.json; его запишет следующая копия');
  }
  if (!hasState(config.backupDir, PICTURE_CHECK)) {
    throw new ConfigError('нет файла meta/.picture-protection.json');
  }

  const lines = readFileSync(config.statusFile, 'utf8').split('\n');
  const complete = lines.pop() === ''; // the text after the last line break
  const match = complete ? OK_LINE.exec(lines.at(-1) ?? '') : null;
  if (!match || match[2] !== newest.name || Number(match[1]) !== newest.sizeBytes) {
    throw new ConfigError('последняя строка статуса не об успехе этой копии');
  }
  const marked = copies.filter((copy) => copy.pictureCalls).length;
  return { name: newest.name, checked: copies.length, marked };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { name, checked, marked } = protectedCopy();
    process.stdout.write(
      `PROTECTED: ${name}; копий проверено: ${checked}, с отметкой: ${marked}\n`
    );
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
