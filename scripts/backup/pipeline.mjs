// One verified backup run: dump -> restore and compare -> [encrypt] -> git check -> publish -> prune.
// Plaintext and the temporary PostgreSQL cluster live only in a private temp directory outside any
// repository, removed on success, failure and interruption. When encryption is off (default), the
// verified custom-format dump is stored in backupDir as an explicit operator exception; when
// encryption is enabled, only ciphertext enters backupDir, and prior unencrypted copies are purged
// only after explicit operator restore confirmation AND the next successful encrypted publish.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { backupDatabaseName, databaseTargetSha256 } from './database-target.mjs';
import {
  BACKUP_ENCRYPTED_SUFFIX,
  BACKUP_PLAIN_SUFFIX,
  BACKUP_PREFIX,
  BUILD_TIMEOUT_MS,
  DROP_THRESHOLD_PERCENT,
  EXIT,
  MESSAGES,
  META_DIR,
  TEMP_MARKER,
  TEMP_PREFIX,
  VERIFY_PICTURES,
  WAITING_CONFIRMATION_NOTE,
  WAITING_FIRST_CONFIRMATION_NOTE,
} from './constants.mjs';
import {
  compareIdentities,
  findDrops,
  parseCounts,
  parseIdentities,
  parseMigration,
  parsePhotoReferences,
  RetentionListError,
  retentionTableNames,
} from './compare.mjs';
import { REPO_ROOT } from './config.mjs';
import {
  clearConfirmationState,
  confirmationTargetPaths,
  readConfirmationState,
  readRecipientPolicy,
  validateConfirmationForTransition,
} from './confirm.mjs';
import { compareFamilies, FAMILY_TABLES, familyPart, parseFamilyReport } from './families.mjs';
import {
  canonicalPath,
  isInsidePath,
  isTempRootUnsafeForGit,
  verifyBackupDirGitIgnored,
} from './git.mjs';
import { barrierStands, completeBarrier, pidAlive } from './lock.mjs';
import {
  checkPictureCalls,
  parsePictureReport,
  PICTURE_TABLES,
  picturePart,
} from './picture-calls.mjs';
import {
  checkBaseline,
  FAMILY_CHECK,
  hasState,
  PICTURE_CHECK,
  pictureBaseline,
  writeState,
} from './protection.mjs';
import { Ledger, LedgerError } from './ledger.mjs';
import { guardedFiles } from './mutations.mjs';
import { RETENTION_TABLES } from './retention-tables.mjs';
import { compareNewest, selectRetention, selectTransitionRetention } from './retention.mjs';
import {
  buildImageArgs,
  cleanupArgs,
  dumpArgs,
  encryptArgs,
  inspectImageArgs,
  Interrupted,
  verifyArgs,
  versionArgs,
} from './docker.mjs';
import {
  cleanupLeftovers,
  ensurePrivateDir,
  fsyncFile,
  inspectBackups,
  listBackups,
  newestCopyLost,
  parseStampTime,
  report,
  reportBusy,
  reportFailure,
  sha256File,
  sha256Text,
  stamp,
  StepError,
  writePrivateCopy,
  writePrivateText,
} from './storage.mjs';

export { listBackups, reportBusy, reportFailure, stamp, StepError, writePrivateCopy };

const containerName = (step) => `clickmoji-backup-${step}-${crypto.randomBytes(6).toString('hex')}`;

function isNonEmptyFile(file) {
  try {
    return statSync(file).size > 0;
  } catch {
    return false;
  }
}

const backupKey = (backupDir) => crypto.createHash('sha256').update(backupDir).digest('hex');

// The host's own removal. Injected only by tests (see removeTemp), which need a deterministic refusal.
const hostRemove = (target) => rmSync(target, { recursive: true, force: true });

function removeQuietly(target, remove = hostRemove) {
  try {
    remove(target);
  } catch {
    // Left in place; the caller checks whether the directory is gone.
  }
}

// Recovers temporary directories that an earlier run of THIS backup directory left behind
// (for example after SIGKILL). A directory is recovered only when its marker names this backup
// directory and a process that no longer exists. The caller holds this directory's lock, so
// no live run of it can exist. Other backup directories, unmarked entries and entries of
// live processes are never touched, whatever their age.
// Each recovered directory goes through removeTemp, the same path a run uses. One that stays
// is a failure: the run stops before any dump, publish or prune.
async function sweepStaleTemp(tempRoot, backupDir, docker) {
  let entries;
  try {
    entries = readdirSync(tempRoot);
  } catch {
    throw new StepError('cleanup', EXIT.failed);
  }
  const key = backupKey(backupDir);
  const stale = [];
  for (const entry of entries) {
    if (!entry.startsWith(TEMP_PREFIX)) continue;
    const full = path.join(tempRoot, entry);
    let marker;
    try {
      marker = JSON.parse(readFileSync(path.join(full, TEMP_MARKER), 'utf8'));
    } catch {
      continue;
    }
    if (marker?.backupKey !== key || !Number.isInteger(marker.pid)) continue;
    if (pidAlive(marker.pid)) continue;
    stale.push(full);
  }
  let stuck = false;
  for (const dir of stale) {
    let gone = false;
    try {
      gone = await removeTemp(dir, docker);
    } catch {
      gone = false;
    }
    if (!gone) stuck = true;
  }
  if (stuck) throw new StepError('cleanup', EXIT.failed);
}

// Row counts of the newest accepted copy of any age, if any, from already-verified entries.
function latestCounts(entries) {
  return [...entries].sort(compareNewest)[0]?.counts ?? null;
}

// Verifies existing backup integrity, durable confirmed-recipient policy, transition/first-identity
// retention bounds, that the newest copy is there, the state of the checks of the families and of the
// picture budget and that a copy of `startedAt` will be the newest, before taking a dump, publishing,
// or pruning any existing copy.
function verifyPreRunState({ config, snapshotRecipientSha256, startedAt }) {
  readConfirmationState(config.backupDir);
  const recipientPolicy = readRecipientPolicy(config.backupDir);
  const inventory = inspectBackups(config.backupDir);
  const { entries } = inventory;

  if (config.encrypt) {
    if (recipientPolicy && recipientPolicy.recipientSha256 !== snapshotRecipientSha256) {
      throw new StepError('recipientMismatch', EXIT.failed);
    }
    const plain = entries.filter((entry) => !entry.encrypted);
    const encrypted = entries.filter((entry) => entry.encrypted);
    if (plain.length > 0) {
      const validation = validateConfirmationForTransition({
        backupDir: config.backupDir,
        entries,
        currentRecipient: config.recipient,
        recipientPolicy,
      });
      if (plain.length > config.keepCount && !validation.valid) {
        throw new StepError('transitionLimitTooLow', EXIT.failed);
      }
    } else if (!recipientPolicy && encrypted.length >= config.keepCount) {
      throw new StepError('confirmFirstEncrypted', EXIT.failed);
    }
  }

  if (newestCopyLost(config.backupDir, entries)) throw new StepError('newestLost', EXIT.failed);
  const baseline = checkBaseline(config.backupDir, entries, FAMILY_CHECK);
  const pictures = pictureBaseline(config.backupDir, entries);
  // The newest copy is found by the time in its name. After the clock went back a new copy would not
  // be the newest: the next run would compare with an older one, and the rotation remove the new one.
  // Names have whole seconds.
  const second = parseStampTime(stamp(startedAt));
  if (entries.some((entry) => entry.time >= second)) throw new StepError('clockBack', EXIT.failed);
  return { ...inventory, baseline, pictures };
}

const andNumber = (key, number, where = '') => `${MESSAGES[key]} (${where}семей: ${number})`;

// The check of families (docs/ops.md, "The check of families in the backup"). Returns the entries for
// the record and the tables whose loss was accepted, or throws. `baseline` null: the check has not
// started, and the start must be a database without any family or mark.
function checkFamilies(baseline, families, allowRowDrop) {
  if (!families) throw new StepError('familyTable', EXIT.failed);
  if (!baseline) {
    if (families.size > 0) throw new StepError('familyStart', EXIT.failed);
    return { entries: [], accepted: [] };
  }
  const { history, lost, tables, entries } = compareFamilies(baseline.entries, families);
  if (history > 0) {
    throw new StepError('familyHistory', EXIT.failed, andNumber('familyHistory', history));
  }
  if (lost > 0 && !allowRowDrop) {
    const where = `таблицы: ${tables.join(', ')}; `;
    throw new StepError('familyRows', EXIT.suspicious, andNumber('familyRows', lost, where));
  }
  return { entries, accepted: tables.map((table) => `public.${table}`) };
}

// The check of the picture budget (docs/ops.md, "The check of the picture budget in the backup").
// Returns the entries for the record, or throws; no option accepts anything here. `baseline` null: the
// check has not started, and the start must be a database without any call, attempt or saved picture.
function checkPictures(baseline, pictures) {
  if (!pictures) throw new StepError('pictureTable', EXIT.failed);
  const refuse = (key, what) => new StepError(key, EXIT.failed, `${MESSAGES[key]} (${what})`);
  // The row is never deleted. It is not put back here: it says in which database paid AI is allowed.
  if (pictures.places !== 1) throw refuse('picturePlace', `строк: ${pictures.places}`);
  if (pictures.brokenPictures > 0) throw refuse('pictureReferences', pictures.brokenPictures);
  if (!baseline && pictures.calls.length + pictures.attempts + pictures.saved > 0) {
    throw new StepError('pictureStart', EXIT.failed);
  }
  const { broken, entries } = checkPictureCalls(baseline?.entries ?? [], pictures);
  if (broken > 0) throw refuse('pictureRows', `строк: ${broken}`);
  return entries;
}

// Copy into the backup directory under a partial name (0600 from creation), then rename.
// A failed guard preserves the current state, including any recovery marker.
function publish({
  files,
  sourceFile,
  name,
  meta,
  copyFile = writePrivateCopy,
  onBeforeMetaRename = null,
}) {
  const { backupDir } = files;
  ensurePrivateDir(backupDir);
  const metaDir = path.join(backupDir, META_DIR);
  ensurePrivateDir(metaDir);
  const partialDump = path.join(backupDir, `.partial-${name}`);
  const partialMeta = path.join(metaDir, `.partial-${name}.json`);
  const finalDump = path.join(backupDir, name);
  const finalMeta = path.join(metaDir, `${name}.json`);
  let dumpMoved = false;
  try {
    if (existsSync(finalDump) || existsSync(finalMeta)) throw new Error('name taken');
    files.remove(partialDump);
    files.remove(partialMeta);
    copyFile(sourceFile, partialDump);
    fsyncFile(partialDump);
    if (statSync(partialDump).size !== meta.sizeBytes || sha256File(partialDump) !== meta.sha256) {
      throw new Error('published digest mismatch');
    }
    const text = JSON.stringify(meta);
    writePrivateText(partialMeta, text);
    // Until the second rename the synced partial record identifies this exact dump.
    files.publishDump(partialDump, finalDump, partialMeta, text);
    dumpMoved = true;
    if (onBeforeMetaRename) onBeforeMetaRename(finalDump, partialMeta, finalMeta);
    files.publishRecord(partialMeta, finalMeta);
  } catch (error) {
    if (error instanceof StepError) throw error;
    if (dumpMoved) {
      files.removeCopyWithMeta(name, { interrupted: true });
    } else {
      files.remove(partialDump);
      files.remove(partialMeta);
    }
    throw new StepError('publish', EXIT.failed);
  }
}

// The names of the tables that lose rows by design. A malformed list is a configuration error.
function readRetentionTables(entries) {
  try {
    return retentionTableNames(entries);
  } catch (error) {
    if (error instanceof RetentionListError) throw new StepError('retentionTables', EXIT.failed);
    throw error;
  }
}

// Throws StepError for a failed step, or Interrupted when the run is aborted.
// The lock is checked again before the copy becomes visible and before anything is pruned:
// a run that no longer holds it must not touch the shared backup names.
async function executeBackup({
  config,
  docker,
  now,
  tempDir,
  lock,
  allowRowDrop = false,
  env = process.env,
  publishCopy = writePrivateCopy,
  onBeforeMetaRename = null,
  onPublished = null,
  onBeforePruneRemove = null,
  projectRoot = REPO_ROOT,
  publishedState = { name: null },
  retentionTables = RETENTION_TABLES,
}) {
  const retentionNames = readRetentionTables(retentionTables);

  // Snapshot the validated recipient key into tempDir (outside any repository) so container
  // encryption and metadata fingerprinting always use the exact same bytes, even if the host
  // recipient file changes mid-run.
  const snapshotRecipientFile = config.encrypt ? path.join(tempDir, 'recipient.txt') : null;
  const snapshotRecipientSha256 = config.encrypt ? sha256Text(config.recipient) : null;
  if (config.encrypt) {
    writePrivateText(snapshotRecipientFile, `${config.recipient}\n`);
  }

  // Fail closed early on corrupted confirmation/policy state, corrupted existing copies,
  // recipient mismatch after confirmation, or incompatible transition/unconfirmed limits.
  const startedAt = now();
  const initialPreflight = verifyPreRunState({ config, snapshotRecipientSha256, startedAt });
  const files = guardedFiles(config.backupDir, lock, initialPreflight.records);
  publishedState.files = files;
  // A run stopped between its publication and these files: the marked copy says that the check began.
  if (initialPreflight.baseline?.recorded === false) writeState(files, FAMILY_CHECK);
  if (initialPreflight.pictures?.recorded === false) writeState(files, PICTURE_CHECK);
  for (const name of initialPreflight.interrupted) {
    files.removeCopyWithMeta(name, { interrupted: true });
  }

  // A container step counts only when its start exited 0 AND the daemon has been seen to hold no
  // container of its name. A zero exit alone is not proof: the daemon may be unreachable or still
  // hold it. A failure of the runner itself (a ledger that cannot be written) is a containers failure.
  const run = async (args, key, exit = EXIT.failed) => {
    let result;
    try {
      result = await docker.run(args);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      throw new StepError('containers', EXIT.failed);
    }
    if (result.code !== 0) throw new StepError(key, exit);
    if (!result.absent) throw new StepError('containers', EXIT.failed);
  };

  // Management calls are bounded by the runner. A call that does not answer is a failure here, never
  // a result: nothing after it runs, and nothing is removed because of it.
  const manage = async (args, key, exit, options) => {
    const result = await docker.manage(args, options);
    if (result.code !== 0) throw new StepError(key, exit);
  };

  await manage(versionArgs(), 'docker', EXIT.unavailable);

  if ((await docker.manage(inspectImageArgs())).code !== 0) {
    await manage(buildImageArgs(), 'image', EXIT.unavailable, { timeoutMs: BUILD_TIMEOUT_MS });
  }

  const dumpFile = path.join(tempDir, 'dump.custom');
  await run(dumpArgs({ name: containerName('dump'), workDir: tempDir }), 'dump');
  if (!isNonEmptyFile(dumpFile)) throw new StepError('dump', EXIT.failed);

  const reportDir = path.join(tempDir, 'out');
  mkdirSync(reportDir);
  writePrivateText(path.join(tempDir, 'picture-tables.txt'), PICTURE_TABLES.join(','));
  await run(verifyArgs({ name: containerName('verify'), workDir: tempDir }), 'verify');

  let sourceIdentities;
  let sourceMigration;
  let identities;
  let migration;
  let counts;
  let brokenPhotos;
  let families;
  let pictures;
  let archiveDatabase;
  try {
    const sourceDir = path.join(reportDir, 'source');
    const restoredDir = path.join(reportDir, 'restored');
    sourceIdentities = parseIdentities(
      readFileSync(path.join(sourceDir, 'identities.tsv'), 'utf8')
    );
    sourceMigration = parseMigration(readFileSync(path.join(sourceDir, 'migration.txt'), 'utf8'));
    identities = parseIdentities(readFileSync(path.join(restoredDir, 'identities.tsv'), 'utf8'));
    migration = parseMigration(readFileSync(path.join(restoredDir, 'migration.txt'), 'utf8'));
    counts = parseCounts(readFileSync(path.join(restoredDir, 'counts.tsv'), 'utf8'));
    brokenPhotos = parsePhotoReferences(
      readFileSync(path.join(restoredDir, 'photo-references.txt'), 'utf8'),
      identities.has('public.users')
    );
    families = parseFamilyReport(
      readFileSync(path.join(restoredDir, 'families.jsonl'), 'utf8'),
      counts
    );
    pictures = parsePictureReport(
      readFileSync(path.join(restoredDir, 'pictures.jsonl'), 'utf8'),
      counts
    );
    archiveDatabase = backupDatabaseName(
      readFileSync(path.join(restoredDir, 'archive.list'), 'utf8')
    );
  } catch {
    throw new StepError('verify', EXIT.failed);
  }
  if (compareIdentities(sourceIdentities, identities).length > 0)
    throw new StepError('verify', EXIT.failed);
  if (sourceMigration !== migration) throw new StepError('verify', EXIT.failed);
  for (const table of identities.keys()) {
    if (!counts.has(table)) throw new StepError('verify', EXIT.failed);
  }

  // A listed table that the database does not have means the list is wrong or ahead of a migration.
  // allowRowDrop accepts lost rows, not a wrong list.
  for (const table of retentionNames) {
    if (!identities.has(table)) throw new StepError('retentionTables', EXIT.failed);
  }

  // The table of own photos may lose any number of rows, but a person whose picture is still such a
  // photo must have it: that is damage and not a choice. allowRowDrop does not accept it.
  if (brokenPhotos > 0) {
    throw new StepError(
      'photoReferences',
      EXIT.failed,
      `${MESSAGES.photoReferences} (${brokenPhotos})`
    );
  }

  // Once the check of families has started it comes first, and replaces the guard of 20% for their
  // tables. Before that the guard covers every table, and then the start must have no family at all.
  const { baseline } = initialPreflight;
  const compared = baseline ? checkFamilies(baseline, families, allowRowDrop) : null;
  // Before the guard too, so that a lost call is named as one. The guard still covers its tables that are
  // not listed.
  const pictureEntries = checkPictures(initialPreflight.pictures, pictures);
  const previous = latestCounts(initialPreflight.entries);
  const exempt = baseline ? new Set([...retentionNames, ...FAMILY_TABLES]) : retentionNames;
  const drops = previous ? findDrops(previous, counts, DROP_THRESHOLD_PERCENT, exempt) : [];
  if (drops.length > 0 && !allowRowDrop) {
    throw new StepError('drop', EXIT.suspicious);
  }
  const familyCheck = compared ?? checkFamilies(null, families, allowRowDrop);
  const confirmedDrops = [
    ...new Set([...drops.map((drop) => drop.table), ...familyCheck.accepted]),
  ];

  let sourceToPublish = dumpFile;
  if (config.encrypt) {
    const encryptedFile = path.join(tempDir, 'dump.age');
    await run(
      encryptArgs({
        name: containerName('encrypt'),
        workDir: tempDir,
        recipientFile: snapshotRecipientFile,
      }),
      'encrypt'
    );
    if (!isNonEmptyFile(encryptedFile)) throw new StepError('encrypt', EXIT.failed);
    sourceToPublish = encryptedFile;
  }

  const suffix = config.encrypt ? BACKUP_ENCRYPTED_SUFFIX : BACKUP_PLAIN_SUFFIX;
  const name = `${BACKUP_PREFIX}${stamp(startedAt)}${suffix}`;

  // Re-check git ignore on the exact physical temporary and final paths (including metadata and
  // confirmation state) right before writing to backupDir.
  const targetPaths = [
    path.join(config.backupDir, `.partial-${name}`),
    path.join(config.backupDir, name),
    path.join(config.backupDir, META_DIR, `.partial-${name}.json`),
    path.join(config.backupDir, META_DIR, `${name}.json`),
    ...confirmationTargetPaths(config.backupDir),
  ];
  const gitCheck = verifyBackupDirGitIgnored({
    backupDir: config.backupDir,
    gitBin: config.gitBin,
    env,
    timeoutMs: config.dockerTimeoutMs,
    projectRoot,
    targetPaths,
  });
  if (!gitCheck.ok) throw new StepError(gitCheck.key, gitCheck.exit);
  if (
    (gitCheck.repoRoot && isInsidePath(canonicalPath(config.statusFile), gitCheck.repoRoot)) ||
    (gitCheck.projectTopLevel &&
      isInsidePath(canonicalPath(config.statusFile), gitCheck.projectTopLevel))
  ) {
    throw new StepError('notIgnored', EXIT.failed);
  }

  // Re-verify existing backup integrity, recipient policy, transition bounds and the order of the
  // copies immediately before publishing, in case any file changed during dump/verify/encrypt.
  if (verifyPreRunState({ config, snapshotRecipientSha256, startedAt }).interrupted.length) {
    throw new StepError('missingMetadata', EXIT.failed);
  }

  const databaseSha256 = ['categories', 'emoji_library_items', 'stored_image_files'].every(
    (table) => identities.has(`public.${table}`) && counts.has(`public.${table}`)
  )
    ? databaseTargetSha256(
        config.containerEnv.DATABASE_URL,
        archiveDatabase,
        'public',
        config.containerEnv
      )
    : null;
  const meta = {
    name,
    encrypted: config.encrypt,
    createdAt: startedAt.toISOString(),
    sizeBytes: statSync(sourceToPublish).size,
    sha256: sha256File(sourceToPublish),
    verify: VERIFY_PICTURES, // brokenPhotos is 0 here; checkFamilies and checkPictures have passed
    verifyScope: 'plaintext',
    ...(databaseSha256 ? { databaseSha256 } : {}),
    ...(config.encrypt && snapshotRecipientSha256
      ? { recipientSha256: snapshotRecipientSha256 }
      : {}),
    migration,
    counts: Object.fromEntries(counts),
    families: familyPart(familyCheck.entries),
    pictureCalls: picturePart(pictureEntries),
    flagged: [],
    ...(confirmedDrops.length > 0 ? { confirmedRowDrops: confirmedDrops } : {}),
  };
  if (!lock.held()) throw new StepError('busy', EXIT.busy);
  if (!barrierStands(config.backupDir)) throw new StepError('barrier', EXIT.failed);
  publish({
    files,
    sourceFile: sourceToPublish,
    name,
    meta,
    copyFile: publishCopy,
    onBeforeMetaRename,
  });
  publishedState.name = name;
  if (onPublished) onPublished(name);
  for (const check of [FAMILY_CHECK, PICTURE_CHECK]) {
    if (!hasState(config.backupDir, check)) writeState(files, check);
  }

  // Transition & pruning run only after the new copy is completely published, and only for the lock holder.
  let pruned = 'ok';
  let waitingForConfirmation = false;
  let waitingNote = null;
  let confirmed = false;
  if (!lock.held()) {
    pruned = 'skipped';
  } else {
    try {
      if (!barrierStands(config.backupDir)) throw new StepError('barrier', EXIT.failed);
      const { entries, interrupted } = inspectBackups(config.backupDir);
      if (interrupted.length) throw new StepError('missingMetadata', EXIT.failed);
      cleanupLeftovers(files);
      const recipientPolicy = readRecipientPolicy(config.backupDir);
      if (config.encrypt) {
        if (recipientPolicy && recipientPolicy.recipientSha256 !== snapshotRecipientSha256) {
          throw new StepError('recipientMismatch', EXIT.failed);
        }
        const hasPlain = entries.some((entry) => !entry.encrypted);
        if (hasPlain) {
          const validation = validateConfirmationForTransition({
            backupDir: config.backupDir,
            entries,
            currentRecipient: config.recipient,
            recipientPolicy,
          });
          confirmed = validation.valid;
          const plan = selectTransitionRetention({
            entries,
            keepCount: config.keepCount,
            encrypt: true,
            confirmed,
            confirmedFile: confirmed ? validation.state.file : null,
          });
          waitingForConfirmation = plan.waitingForConfirmation;
          waitingNote = waitingForConfirmation ? WAITING_CONFIRMATION_NOTE : null;
          for (const old of plan.remove) {
            if (onBeforePruneRemove) onBeforePruneRemove(old, plan);
            files.removeCopyWithMeta(old);
          }
          if (confirmed && !listBackups(config.backupDir).some((entry) => !entry.encrypted)) {
            clearConfirmationState(files);
          }
        } else {
          const { remove } = selectRetention(entries, config.keepCount, {
            preferredRecipientSha256: recipientPolicy?.recipientSha256 ?? null,
          });
          for (const old of remove) {
            if (onBeforePruneRemove) onBeforePruneRemove(old, { remove });
            files.removeCopyWithMeta(old);
          }
          clearConfirmationState(files);
          if (!recipientPolicy) {
            waitingForConfirmation = true;
            waitingNote = WAITING_FIRST_CONFIRMATION_NOTE;
          }
        }
      } else {
        const { remove } = selectRetention(entries, config.keepCount);
        for (const old of remove) {
          if (onBeforePruneRemove) onBeforePruneRemove(old, { remove });
          files.removeCopyWithMeta(old);
        }
        // Any successful unencrypted publication starts a fresh unencrypted baseline and
        // invalidates any older encrypted-restore confirmation, while keeping durable recipient policy.
        clearConfirmationState(files);
      }
    } catch (error) {
      if (error instanceof StepError) throw error;
      pruned = 'incomplete';
      waitingForConfirmation =
        config.encrypt &&
        !confirmed &&
        listBackups(config.backupDir).some((entry) => !entry.encrypted);
      if (waitingForConfirmation) waitingNote = WAITING_CONFIRMATION_NOTE;
    }
  }
  return {
    name,
    sizeBytes: meta.sizeBytes,
    verify: 'ok',
    pruned,
    waitingForConfirmation,
    waitingNote,
  };
}

// Containers a previous run recorded and could not clear. Each is reconciled from the state the
// ledger holds for it, and must be cleared; until all are, this run does nothing else. A name that is
// still pending (its create was never seen) stays, and so does this run. The same for a container that is
// not proven ours, which nothing here removes: every one of them is looked at, so that all are named.
async function recoverContainers(docker, ledger) {
  let entries;
  try {
    entries = ledger.entries();
  } catch (error) {
    if (error instanceof LedgerError) throw new StepError('containers', EXIT.failed);
    throw error;
  }
  let clear = true;
  for (const entry of entries) clear = (await docker.reconcileRecorded(entry)) && clear;
  if (!clear) throw new StepError('containers', EXIT.failed);
}

// Every entry of the directory except the ownership marker.
function removeContents(tempDir, remove) {
  let entries;
  try {
    entries = readdirSync(tempDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry !== TEMP_MARKER) removeQuietly(path.join(tempDir, entry), remove);
  }
}

// True when anything but the marker is left, or when that cannot be told.
function contentsLeft(tempDir) {
  if (!existsSync(tempDir)) return false;
  try {
    return readdirSync(tempDir).some((entry) => entry !== TEMP_MARKER);
  } catch {
    return true;
  }
}

// Returns true only when the directory is gone. Contents go first, on the host. Container-written
// files may belong to another uid, so anything left is emptied from inside the tools image. That
// fallback is a container like any other: tracked in the ledger before it starts. Its absence must
// be proven (absent) before the host looks again; an unproven fallback stops everything here, so
// nothing is removed under a container that may still exist. The marker goes last, so a directory
// that is not fully removed keeps the marker a later sweep needs. Exported for the real-Docker test.
export async function removeTemp(tempDir, docker, remove = hostRemove) {
  removeContents(tempDir, remove);
  if (contentsLeft(tempDir)) {
    const cleanup = await docker.runAfterShutdown(
      cleanupArgs({ name: containerName('cleanup'), workDir: tempDir })
    );
    if (!cleanup.absent) return false;
    removeContents(tempDir, remove);
    if (contentsLeft(tempDir)) return false;
  }
  removeQuietly(path.join(tempDir, TEMP_MARKER), remove);
  removeQuietly(tempDir, remove);
  return !existsSync(tempDir);
}

// Names the containers that are not cleared, and why: a person may have to look at them.
function containersFailure(docker) {
  const left = docker.leftBehind();
  const detail = left ? `${MESSAGES.containers}: ${left}` : undefined;
  return { ok: false, key: 'containers', exit: EXIT.failed, detail };
}

function classify(error) {
  if (error instanceof StepError)
    return { ok: false, key: error.key, exit: error.exit, detail: error.detail };
  if (error instanceof Interrupted)
    return { ok: false, key: 'interrupted', exit: EXIT.interrupted };
  return { ok: false, key: 'internal', exit: EXIT.failed };
}

// The caller is the writer: it runs under the lock it was started with (see lock.mjs), passed in
// as `lock`. Without a held lock nothing is done and the run is reported busy.
// Never throws for an expected failure: the outcome is written to the status file and returned.
// The lock is held until the very end: containers, plaintext and the temporary directory are all
// dealt with before release() lets the next process in.
export async function runBackup({
  config,
  docker,
  lock,
  now = () => new Date(),
  tempRoot = os.tmpdir(),
  allowRowDrop = false,
  env = process.env,
  publishCopy = writePrivateCopy,
  onBeforeMetaRename = null,
  onPublished = null,
  onBeforePruneRemove = null,
  projectRoot = REPO_ROOT,
  retentionTables = RETENTION_TABLES,
}) {
  // Check git ignore before creating or modifying backupDir so a non-ignored path stays untouched.
  const gitCheck = verifyBackupDirGitIgnored({
    backupDir: config.backupDir,
    gitBin: config.gitBin,
    env,
    timeoutMs: config.dockerTimeoutMs,
    projectRoot,
    targetPaths: confirmationTargetPaths(config.backupDir),
  });
  if (!gitCheck.ok) {
    return reportFailure(config, gitCheck.key, gitCheck.exit, now);
  }
  if (
    (gitCheck.repoRoot && isInsidePath(canonicalPath(config.statusFile), gitCheck.repoRoot)) ||
    (gitCheck.projectTopLevel &&
      isInsidePath(canonicalPath(config.statusFile), gitCheck.projectTopLevel))
  ) {
    return reportFailure(config, 'notIgnored', EXIT.failed, now);
  }

  // Ensure temporary plaintext storage is strictly outside any repository and outside backupDir.
  try {
    const resolvedTmp = canonicalPath(tempRoot);
    if (
      isInsidePath(resolvedTmp, canonicalPath(projectRoot)) ||
      isInsidePath(resolvedTmp, canonicalPath(config.backupDir)) ||
      isTempRootUnsafeForGit(resolvedTmp, {
        gitBin: config.gitBin,
        env,
        timeoutMs: config.dockerTimeoutMs,
      })
    ) {
      return reportFailure(config, 'cleanup', EXIT.failed, now);
    }
  } catch {
    return reportFailure(config, 'cleanup', EXIT.failed, now);
  }

  ensurePrivateDir(config.backupDir);
  if (!lock?.held()) return reportBusy(config, now);
  if (!completeBarrier(config.backupDir)) {
    return reportFailure(config, 'barrier', EXIT.failed, now);
  }

  const ledger = new Ledger(config.backupDir);
  docker.bindLedger(ledger);

  let result;
  let tempDir = null;
  const publishedState = { name: null, files: null };
  try {
    await recoverContainers(docker, ledger);
    await sweepStaleTemp(tempRoot, config.backupDir, docker);
    tempDir = mkdtempSync(path.join(tempRoot, TEMP_PREFIX));
    writeFileSync(
      path.join(tempDir, TEMP_MARKER),
      JSON.stringify({ pid: process.pid, backupKey: backupKey(config.backupDir) }),
      { mode: 0o600 }
    );
    const backupOutcome = await executeBackup({
      config,
      docker,
      now,
      tempDir,
      lock,
      allowRowDrop,
      env,
      publishCopy,
      onBeforeMetaRename,
      onPublished,
      onBeforePruneRemove,
      projectRoot,
      publishedState,
      retentionTables,
    });
    result = {
      ok: true,
      ...backupOutcome,
    };
  } catch (error) {
    result = classify(error);
  }
  // True only when the newly published copy remains on disk.
  const saved =
    publishedState.name !== null && existsSync(path.join(config.backupDir, publishedState.name));

  // Containers first. Until every container is proven gone, nothing may be removed under them.
  // A container that stays unproven remains in the ledger, which blocks every later run until
  // it is proven gone; the temporary directory is kept for the same reason.
  let containersGone = false;
  try {
    containersGone = await docker.shutdown();
  } catch {
    containersGone = false;
  }
  if (!containersGone) {
    await releaseQuietly(lock);
    return report(config, now, containersFailure(docker), saved);
  }

  let removed = true;
  try {
    if (tempDir) removed = await removeTemp(tempDir, docker);
  } catch {
    removed = false;
  }
  // The cleanup container was started after shutdown(): it must be proven gone as well.
  let allGone = false;
  try {
    allGone = await docker.settle();
  } catch {
    allGone = false;
  }
  // The last look at every surviving pair, still under the lock: a record lost during the final
  // removal, or while the containers were being stopped, must not end as a success.
  if (result.ok) {
    try {
      publishedState.files.verify();
    } catch (error) {
      result = classify(error);
    }
  }
  await releaseQuietly(lock);
  if (!allGone) return report(config, now, containersFailure(docker), saved);
  if (!removed) {
    // Plaintext left on disk is reported even when the copy itself succeeded.
    result = { ok: false, key: 'cleanup', exit: EXIT.failed };
  }
  return report(config, now, result, saved);
}

// Release is the last thing a run does. A failure here cannot leave a live owner behind: the
// descriptor belongs to this process, and the kernel frees the lock when it exits.
async function releaseQuietly(lock) {
  try {
    await lock.release();
  } catch {
    // Nothing more to do: the process is about to exit, and so is its hold on the lock.
  }
}
