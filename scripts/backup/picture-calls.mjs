// The picture budget in a copy (AGE-2098): the report of container/picture-report.sql, the part of the
// record that keeps it, and the check of INV-4 in the copy itself and against the previous one. Nothing
// here reads or writes a file. Every malformed input is a failure, never «no calls».
//
// INV-4: a row of image_ai_calls is never deleted and never weakens. The database refuses the same
// changes; this check finds what was lost or changed past its triggers.
import crypto from 'node:crypto';
import { ReportError } from './compare.mjs';

export const CALLS_TABLE = 'public.image_ai_calls';
export const ATTEMPTS_TABLE = 'public.personal_emoji_attempts';
export const SAVED_TABLE = 'public.personal_emojis';
export const MONTHS_TABLE = 'public.ai_monthly_budgets';
export const PLACE_TABLE = 'public.image_ai_call_place';
export const DRAFTS_TABLE = 'public.personal_emoji_drafts';
// The one list of what a checked copy must have, each table with its count. container/verify.sh gets it
// from the host in picture-tables.txt.
export const PICTURE_TABLES = Object.freeze([
  CALLS_TABLE,
  PLACE_TABLE,
  ATTEMPTS_TABLE,
  SAVED_TABLE,
  DRAFTS_TABLE,
  MONTHS_TABLE,
]);
// The months are older. A copy with none of the others is from before the migration.
const NEW_TABLES = PICTURE_TABLES.filter((table) => table !== MONTHS_TABLE);

const PART_VERSION = 1;
const STATES = new Set(['open', 'settled', 'unknown', 'cancelled']);
const ATTEMPTS = new Set(['none', 'owner', 'other']);
const SHA256_HEX = /^[0-9a-f]{64}$/;

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// All tables are counted, and the place has its one row. `counts` is a Map.
const isComplete = (counts) =>
  PICTURE_TABLES.every((table) => isCount(counts.get(table))) && counts.get(PLACE_TABLE) === 1;

// Whether the check may start after a copy without its mark. One from before the migration says nothing
// about pictures. The code of #272 can also make a copy between the migration and its own update: that
// one must show that nothing was there yet, or a loss since then would look like a clean start.
export const allowsStart = (counts) =>
  !NEW_TABLES.some((table) => counts.has(table)) ||
  (isComplete(counts) &&
    [CALLS_TABLE, ATTEMPTS_TABLE, SAVED_TABLE].every((table) => counts.get(table) === 0));

function parseCall(fields) {
  const [
    number,
    callId,
    month,
    kind,
    reserved,
    recorded,
    state,
    ownerHash,
    accountDeleted,
    accountExists,
    attempt,
  ] = fields;
  if (
    fields.length !== 11 ||
    ![number, month, reserved].every(Number.isSafeInteger) ||
    ![callId, kind, state].every((value) => typeof value === 'string') ||
    !(recorded === null || Number.isSafeInteger(recorded)) ||
    !(ownerHash === null || typeof ownerHash === 'string') ||
    typeof accountDeleted !== 'boolean' ||
    typeof accountExists !== 'boolean' ||
    !ATTEMPTS.has(attempt)
  ) {
    throw new ReportError('pictures: bad call');
  }
  return {
    number,
    callId,
    month,
    kind,
    reserved,
    recorded,
    state,
    ownerHash,
    accountDeleted,
    accountExists,
    attempt,
  };
}

// Returns null for a database that lacks one of PICTURE_TABLES, else { calls, months, attempts,
// attemptsWithoutCall, saved, brokenPictures, places }; `months` maps a month to what it has as spent,
// `places` is the number of rows of image_ai_call_place. `counts` are the row counts of the same
// restored database, made by another query: a report that disagrees with them is incomplete.
export function parsePictureReport(text, counts) {
  if (text === 'no-table\n') {
    if (PICTURE_TABLES.every((table) => counts.has(table))) {
      throw new ReportError('pictures: tables not read');
    }
    return null;
  }
  if (!PICTURE_TABLES.every((table) => isCount(counts.get(table)))) {
    throw new ReportError('pictures: table not counted');
  }
  if (!text.endsWith('\n')) throw new ReportError('pictures: cut');
  const calls = [];
  const months = new Map();
  let end = null;
  for (const line of text.slice(0, -1).split('\n')) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new ReportError('pictures: bad line');
    }
    const [kind, ...fields] = Array.isArray(row) ? row : [];
    if (kind === 'call') {
      calls.push(parseCall(fields));
    } else if (kind === 'month') {
      const [month, spent] = fields;
      if (fields.length !== 2 || !Number.isSafeInteger(month) || !isCount(spent))
        throw new ReportError('pictures: bad month');
      if (months.has(month)) throw new ReportError('pictures: repeated month');
      months.set(month, spent);
    } else if (kind === 'end' && !end && fields.length === 6 && fields.every(isCount)) {
      end = fields;
    } else {
      throw new ReportError('pictures: unknown line');
    }
  }
  if (!end) throw new ReportError('pictures: incomplete');
  const [callCount, monthCount, attempts, attemptsWithoutCall, saved, brokenPictures] = end;
  if (
    callCount !== calls.length ||
    monthCount !== months.size ||
    counts.get(CALLS_TABLE) !== callCount ||
    counts.get(MONTHS_TABLE) !== monthCount ||
    counts.get(ATTEMPTS_TABLE) !== attempts ||
    counts.get(SAVED_TABLE) !== saved
  ) {
    throw new ReportError('pictures: incomplete');
  }
  return {
    calls,
    months,
    attempts,
    attemptsWithoutCall,
    saved,
    brokenPictures,
    places: counts.get(PLACE_TABLE),
  };
}

// One digest over everything of a call that never changes, `ownerHash` included. The random `callId`
// is in it, so it can be compared but leads to nobody. A change here makes every stored digest wrong;
// that would need a new version of the part.
export const callDigest = ({ number, callId, month, kind, reserved, ownerHash }) =>
  sha256(JSON.stringify([number, callId, month, kind, reserved, ownerHash]));

// What each state records: nothing yet, any proven cost, the full reservation, nothing was sent.
function isRecorded({ state, recorded, reserved }) {
  if (reserved < 0) return false;
  if (state === 'open') return recorded === null;
  if (state === 'settled') return recorded !== null && recorded >= 0;
  if (state === 'unknown') return recorded === reserved;
  return state === 'cancelled' && recorded === 0;
}

// `accountDeleted` is true exactly when the account is gone, and its attempt goes with it. So an
// account that is there again under the id of a deleted one is refused here: no trigger notices it.
function isOwned({ kind, ownerHash, accountDeleted, accountExists, attempt }) {
  if (kind === 'other') return ownerHash === null && !accountDeleted && attempt === 'none';
  if (kind !== 'personal' || !SHA256_HEX.test(ownerHash ?? '')) return false;
  return accountDeleted
    ? !accountExists && attempt === 'none'
    : accountExists && attempt === 'owner';
}

// Whether the call may have become this since the previous copy.
function follows(before, call) {
  if (before.sha256 !== callDigest(call)) return false;
  if (before.accountDeleted && !call.accountDeleted) return false;
  if (before.state === call.state && before.recordedMicroUsd === call.recorded) return true;
  if (before.state === 'open') return true;
  return (
    before.state !== 'cancelled' &&
    call.state === 'settled' &&
    call.recorded > before.recordedMicroUsd
  );
}

// Checks INV-4 on the calls of a restored copy and against those in the record of the previous one
// (`previous`, entries of its part, numbered from 1 without a gap; empty at the start).
//   broken   how many rows are missing or not allowed: calls, attempts without a call, and months that
//            hold less than their calls
//   entries  the part of the new record; meaningful only when nothing is broken
export function checkPictureCalls(previous, { calls, months, attemptsWithoutCall }) {
  const byNumber = new Map();
  const recorded = new Map();
  let broken = attemptsWithoutCall;
  let last = previous.length;
  for (const call of calls) {
    // Exact also beyond what a number holds.
    recorded.set(call.month, (recorded.get(call.month) ?? 0n) + BigInt(call.recorded ?? 0));
    if (call.number < 1 || byNumber.has(call.number)) {
      broken += 1;
      continue;
    }
    byNumber.set(call.number, call);
    last = Math.max(last, call.number);
  }
  broken += last - byNumber.size; // the numbers that nobody has
  for (const [number, call] of byNumber) {
    const before = previous[number - 1];
    if (!isRecorded(call) || !isOwned(call) || (before && !follows(before, call))) broken += 1;
  }
  for (const [month, sum] of recorded) {
    if (sum > BigInt(months.get(month) ?? 0)) broken += 1;
  }
  const entries = [...byNumber.values()]
    .sort((a, b) => a.number - b.number)
    .map((call) => ({
      number: call.number,
      recordedMicroUsd: call.recorded,
      state: call.state,
      accountDeleted: call.accountDeleted,
      sha256: callDigest(call),
    }));
  return { broken, entries };
}

const canonicalEntries = (entries) =>
  JSON.stringify(
    entries.map(({ number, recordedMicroUsd, state, accountDeleted, sha256: digest }) => [
      number,
      recordedMicroUsd,
      state,
      accountDeleted,
      digest,
    ])
  );

// The part of the record of a copy. No callId, no id and no hash of an account is in it.
export const picturePart = (entries) => ({
  version: PART_VERSION,
  sha256: sha256(canonicalEntries(entries)),
  entries,
});

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function isEntry(entry, index) {
  if (!isObject(entry) || entry.number !== index + 1 || !STATES.has(entry.state)) return false;
  const { recordedMicroUsd: recorded, state, accountDeleted, sha256: digest } = entry;
  if (typeof accountDeleted !== 'boolean') return false;
  if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) return false;
  if (state === 'open') return recorded === null;
  return isCount(recorded) && (state !== 'cancelled' || recorded === 0);
}

// The entries of the part, or null when it is absent, of an unknown version or not complete. The digest
// covers every entry, and the record must have the counts of all six tables, with one row of the place.
export function readPicturePart(part, counts) {
  if (!isObject(part) || part.version !== PART_VERSION || !Array.isArray(part.entries)) return null;
  const { entries } = part;
  if (!entries.every(isEntry) || part.sha256 !== sha256(canonicalEntries(entries))) return null;
  const complete =
    isComplete(new Map(Object.entries(counts ?? {}))) && counts[CALLS_TABLE] === entries.length;
  return complete ? entries : null;
}
