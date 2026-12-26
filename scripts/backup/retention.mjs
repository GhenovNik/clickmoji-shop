// Pruning policy: keep the N newest successful copies (default 2), and preserve unencrypted
// copies across the encryption cutover until operator restore confirmation + next encrypted publish.
//
// The newest copy is always kept, with every limit and in every mode: it is the one the run has just
// published (a run whose name would not be the newest stops, see verifyPreRunState), and the next run
// compares the families, the picture calls and the row counts with it. An older copy in its place
// would hide a loss.
import { DEFAULT_RETENTION_COUNT } from './constants.mjs';

const compareOldest = (a, b) => a.time - b.time || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
// The one order of copies: whoever needs the newest copy sorts with this.
export const compareNewest = (a, b) => -compareOldest(a, b);
const isEncryptedEntry = (entry) =>
  typeof entry.encrypted === 'boolean' ? entry.encrypted : entry.name.endsWith('.dump.age');

// entries: [{ name, time: Date }]. Returns the names to keep and to remove.
// When preferredRecipientSha256 is set, copies matching the confirmed recipient are prioritized
// over unconfirmed/non-matching copies so old unconfirmed keys never evict confirmed copies.
export function selectRetention(
  entries,
  keepCount = DEFAULT_RETENTION_COUNT,
  { preferredRecipientSha256 = null } = {}
) {
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new Error('keepCount must be an integer >= 1');
  }
  const ranked = [...entries].sort((a, b) => {
    if (preferredRecipientSha256) {
      const aMatch = a.recipientSha256 === preferredRecipientSha256 ? 1 : 0;
      const bMatch = b.recipientSha256 === preferredRecipientSha256 ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    return compareNewest(a, b);
  });
  const keepSet = new Set(ranked.slice(0, keepCount).map((entry) => entry.name));
  return {
    keep: entries.map((entry) => entry.name).filter((name) => keepSet.has(name)),
    remove: entries.map((entry) => entry.name).filter((name) => !keepSet.has(name)),
  };
}

// The names of the pinned copies and of the newest one, then of the other encrypted copies, newest
// first, while there is room within keepCount.
function keepNames(pinned, encrypted, keepCount) {
  const newestFirst = [...encrypted].sort(compareNewest);
  const names = new Set([...pinned, ...newestFirst.slice(0, 1)].map((entry) => entry.name));
  for (const { name } of newestFirst) {
    if (names.size >= keepCount) break;
    names.add(name);
  }
  return names;
}

// Transition-aware retention for verified backups across .dump and .dump.age formats:
// - When encryption is off: unified N-copy retention across both formats.
// - When encryption is on and no unencrypted copies exist: unified N-copy retention.
// - When encryption is on, unencrypted copies exist, and confirmed === true:
//   keep the operator-confirmed encrypted copy, the newest copy, and other encrypted copies up to N
//   (at N = 1 these two make one more than N on this run; the next one is back at N). Excess
//   encrypted copies are removed first, then unencrypted copies oldest-to-newest.
// - When encryption is on, unencrypted copies exist, and confirmed === false:
//   keep up to N newest unencrypted copies, the first encrypted copy of the current transition that
//   can be confirmed, and the newest copy. One of earlier code cannot be confirmed: it would
//   hold the place for good. Other .age copies fill only free slots in the normal
//   limit N, capping total retained copies at max(N, plainKept + 2) (at most N + 2).
export function selectTransitionRetention({
  entries,
  keepCount = DEFAULT_RETENTION_COUNT,
  encrypt = false,
  confirmed = false,
  confirmedFile = null,
}) {
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new Error('keepCount must be an integer >= 1');
  }
  if (!encrypt) {
    return {
      ...selectRetention(entries, keepCount),
      waitingForConfirmation: false,
    };
  }
  const plain = entries.filter((entry) => !isEncryptedEntry(entry));
  const encrypted = entries.filter((entry) => isEncryptedEntry(entry));
  if (plain.length === 0) {
    return {
      ...selectRetention(entries, keepCount),
      waitingForConfirmation: false,
    };
  }
  if (confirmed) {
    const confirmedEntry = confirmedFile
      ? encrypted.find((entry) => entry.name === confirmedFile)
      : null;
    if (!confirmedEntry) {
      throw new Error('confirmedFile must match an encrypted entry when confirmed is true');
    }
    const keepSet = keepNames([confirmedEntry], encrypted, keepCount);
    // Prune excess/unconfirmed ciphertext first and open copies oldest-to-newest last so any
    // interruption point during cleanup preserves an available verified copy.
    const removeEncrypted = encrypted
      .filter((entry) => !keepSet.has(entry.name))
      .sort(compareOldest);
    const removePlain = [...plain].sort(compareOldest);
    return {
      keep: entries.map((entry) => entry.name).filter((name) => keepSet.has(name)),
      remove: [...removeEncrypted, ...removePlain].map((entry) => entry.name),
      waitingForConfirmation: false,
    };
  }

  if (plain.length > keepCount) {
    throw new Error('keepCount cannot be smaller than unencrypted backups before confirmation');
  }
  const [latestPlain] = [...plain].sort(compareNewest);
  const firstEncrypted = encrypted
    .filter((entry) => compareOldest(entry, latestPlain) > 0 && entry.pictureCalls)
    .sort(compareOldest)
    .slice(0, 1);
  const keepSet = keepNames([...plain, ...firstEncrypted], encrypted, keepCount);
  const removeEncrypted = encrypted.filter((entry) => !keepSet.has(entry.name)).sort(compareOldest);
  return {
    keep: entries.map((entry) => entry.name).filter((name) => keepSet.has(name)),
    remove: removeEncrypted.map((entry) => entry.name),
    waitingForConfirmation: true,
  };
}
