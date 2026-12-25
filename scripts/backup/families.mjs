// The families in a copy (AGE-2097): the report of container/family-report.sql, the part of the
// record that keeps it, and the comparison of a new copy with the previous one. Nothing here reads or
// writes a file. Every malformed input is a failure, never «no families».
//
// The site writes a mark into family_removals for every deletion it allows. So rows that are gone
// with a mark went lawfully, and rows that are gone without one are lost.
import crypto from 'node:crypto';
import { ReportError } from './compare.mjs';

// What is counted for a family, and the table it is counted in.
const TABLES = Object.freeze({
  families: 'families',
  members: 'family_members',
  lists: 'family_lists',
  items: 'family_items',
  events: 'family_events',
  notifications: 'family_notifications',
  products: 'products',
});
const COLUMNS = Object.keys(TABLES);
const REMOVED = COLUMNS.slice(1); // the numbers of a mark; the family itself is `familyEnded`
export const REMOVALS_TABLE = 'public.family_removals';
// For these the comparison per family replaces the guard of 20%. `products` keeps that guard too.
export const FAMILY_TABLES = Object.freeze(
  COLUMNS.filter((column) => column !== 'products').map((column) => `public.${TABLES[column]}`)
);

const PART_VERSION = 1;
const STATES = new Set(['present', 'ended', 'accepted']);
const REASONS = new Set([
  'left',
  'removed',
  'account_deleted',
  'list_deleted',
  'item_removed',
  'product_deleted',
]);
const SHA256_HEX = /^[0-9a-f]{64}$/;

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isId = (value) => typeof value === 'string' && value !== '';
const noRows = () => Object.fromEntries(COLUMNS.map((column) => [column, 0]));

function parseMark(fields) {
  const [familyId, number, id, reason, familyEnded, ...rest] = fields;
  const removed = rest.slice(0, REMOVED.length);
  const [createdAt] = rest.slice(REMOVED.length);
  if (
    rest.length !== REMOVED.length + 1 ||
    !isId(familyId) ||
    !isId(id) ||
    !isCount(number) ||
    !REASONS.has(reason) ||
    typeof familyEnded !== 'boolean' ||
    !removed.every(isCount) ||
    !Number.isSafeInteger(createdAt)
  ) {
    throw new ReportError('families: bad mark');
  }
  return {
    familyId,
    number,
    id,
    reason,
    familyEnded,
    ...Object.fromEntries(REMOVED.map((column, index) => [column, removed[index]])),
    createdAt,
  };
}

// The one canonical form of a mark: every field, in this order, the time as whole milliseconds. It
// does not depend on the order of the report, of its keys, or on the session that read it. A change
// here makes every stored digest wrong; that would need a new version of the part.
const canonicalMark = (mark) =>
  `${JSON.stringify([
    mark.familyId,
    mark.number,
    mark.id,
    mark.reason,
    mark.familyEnded,
    ...REMOVED.map((column) => mark[column]),
    mark.createdAt,
  ])}\n`;

export const marksDigest = (marks) => sha256(marks.map(canonicalMark).join(''));

// Returns null for a database without family_removals, else a map: id of a family -> { rows, marks },
// with the marks by their number. `counts` are the row counts of the same restored database, made by
// another query: a report that disagrees with them is incomplete.
export function parseFamilyReport(text, counts) {
  if (text === 'no-table\n') {
    if (counts.has(REMOVALS_TABLE)) throw new ReportError('families: table not read');
    return null;
  }
  if (!text.endsWith('\n')) throw new ReportError('families: cut');
  const families = new Map();
  const marks = [];
  let end = null;
  for (const line of text.slice(0, -1).split('\n')) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new ReportError('families: bad line');
    }
    const [kind, ...fields] = Array.isArray(row) ? row : [];
    if (kind === 'family') {
      const [id, ...numbers] = fields;
      if (!isId(id) || numbers.length !== REMOVED.length || !numbers.every(isCount))
        throw new ReportError('families: bad family');
      if (families.has(id)) throw new ReportError('families: repeated family');
      const rows = { ...noRows(), families: 1 };
      REMOVED.forEach((column, index) => {
        rows[column] = numbers[index];
      });
      families.set(id, { rows, marks: [] });
    } else if (kind === 'mark') {
      marks.push(parseMark(fields));
    } else if (kind === 'end' && !end && fields.length === 3 && fields.every(isCount)) {
      end = fields;
    } else {
      throw new ReportError('families: unknown line');
    }
  }
  const present = [...families.values()];
  const total = (column) => present.reduce((sum, { rows }) => sum + rows[column], 0);
  if (
    !end ||
    end[0] !== families.size ||
    end[1] !== total('products') ||
    end[2] !== marks.length ||
    counts.get(REMOVALS_TABLE) !== marks.length ||
    COLUMNS.some(
      (column) => column !== 'products' && counts.get(`public.${TABLES[column]}`) !== total(column)
    )
  ) {
    throw new ReportError('families: incomplete');
  }
  for (const mark of marks) {
    if (!families.has(mark.familyId)) families.set(mark.familyId, { rows: noRows(), marks: [] });
    families.get(mark.familyId).marks.push(mark);
  }
  for (const family of families.values()) family.marks.sort((a, b) => a.number - b.number);
  return families;
}

// Compares the families of a restored copy with those in the record of the previous one (`previous`,
// entries of its family part). Two steps, and the caller stops on either:
//   history  number of families whose marks are not the old ones followed by lawful new ones
//   lost     number of families that lost rows no new mark explains, and `tables` where. A person may
//            accept this one, and `entries` is written as if they did
export function compareFamilies(previous, current) {
  const before = new Map(previous.map((entry) => [entry.id, entry]));
  const tables = new Set();
  const entries = [];
  let history = 0;
  let lost = 0;
  for (const id of [...new Set([...before.keys(), ...current.keys()])].sort()) {
    const old = before.get(id);
    const { rows, marks } = current.get(id) ?? { rows: noRows(), marks: [] };
    const known = old?.marks ?? 0;
    const fresh = marks.slice(known);
    const present = rows.families === 1;
    const ended = marks.at(-1)?.familyEnded === true;

    const sound =
      marks.length >= known &&
      marks.every(({ number }, index) => number === index + 1) &&
      marks.slice(0, -1).every(({ familyEnded }) => !familyEnded) &&
      (!old || marksDigest(marks.slice(0, known)) === old.marksSha256) &&
      !(ended && present) &&
      !(old?.state === 'ended' && fresh.length > 0) &&
      // Marks without rows: the family ended, or a person accepted its loss, or the loss is new and
      // the second step names it. A family that no copy has seen has none of these.
      (present || ended || old?.state === 'accepted' || old?.state === 'present');
    if (!sound) history += 1;

    if (old?.state === 'present') {
      const missing = REMOVED.filter(
        (column) =>
          rows[column] < old.rows[column] - fresh.reduce((sum, mark) => sum + mark[column], 0)
      );
      if (!present && fresh.at(-1)?.familyEnded !== true) missing.unshift('families');
      if (missing.length > 0) lost += 1;
      for (const column of missing) tables.add(TABLES[column]);
    }

    entries.push({
      id,
      state: present ? 'present' : ended ? 'ended' : 'accepted',
      rows,
      marks: marks.length,
      marksSha256: marksDigest(marks),
    });
  }
  return { history, lost, tables: [...tables].sort(), entries };
}

const canonicalEntries = (entries) =>
  JSON.stringify(
    entries.map(({ id, state, rows, marks, marksSha256 }) => [
      id,
      state,
      ...COLUMNS.map((column) => rows[column]),
      marks,
      marksSha256,
    ])
  );

// The part of the record of a copy: ids of families and numbers, nothing else.
export const familyPart = (entries) => ({
  version: PART_VERSION,
  sha256: sha256(canonicalEntries(entries)),
  entries,
});

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function isEntry(entry) {
  if (!isObject(entry) || !isId(entry.id) || !STATES.has(entry.state)) return false;
  const { rows, marks, marksSha256, state } = entry;
  if (!isObject(rows) || !COLUMNS.every((column) => isCount(rows[column]))) return false;
  if (!isCount(marks) || typeof marksSha256 !== 'string' || !SHA256_HEX.test(marksSha256))
    return false;
  if (state === 'present') return rows.families === 1;
  return COLUMNS.every((column) => rows[column] === 0) && (state !== 'ended' || marks > 0);
}

// The entries of a family part, or null when it is absent, of an unknown version or not complete. The
// digest covers every entry, and the sums must agree with the counts of the tables in the record.
export function readFamilyPart(part, counts) {
  if (!isObject(part) || part.version !== PART_VERSION || !Array.isArray(part.entries)) return null;
  const { entries } = part;
  if (!entries.every(isEntry) || new Set(entries.map(({ id }) => id)).size !== entries.length)
    return null;
  if (part.sha256 !== sha256(canonicalEntries(entries))) return null;
  const agrees = (table, valueOf) =>
    counts[table] === entries.reduce((sum, entry) => sum + valueOf(entry), 0);
  const complete =
    agrees(REMOVALS_TABLE, ({ marks }) => marks) &&
    COLUMNS.every(
      (column) =>
        column === 'products' || agrees(`public.${TABLES[column]}`, ({ rows }) => rows[column])
    );
  return complete ? entries : null;
}
