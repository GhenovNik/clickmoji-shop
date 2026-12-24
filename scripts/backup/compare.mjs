// Parsing and comparison of the describe reports written by container/verify.sh.
// Any malformed line throws: an unreadable report is a failed verification, never "empty".
import { DROP_THRESHOLD_PERCENT } from './constants.mjs';

export class ReportError extends Error {}

export class RetentionListError extends Error {}

// A schema-qualified name as format('%I.%I') prints it in the reports: each part is either a plain
// lower-case identifier or a quoted one.
const NAME_PART = String.raw`(?:[a-z_][a-z0-9_]*|"(?:[^"\t\r\n]|"")+")`;
const QUALIFIED_NAME = new RegExp(`^${NAME_PART}\\.${NAME_PART}$`);

// Names in the list of tables that lose rows by design (retention-tables.mjs). Any malformed entry throws: a list that cannot
// be trusted must not decide which row drops are accepted.
export function retentionTableNames(entries) {
  if (!Array.isArray(entries)) throw new RetentionListError('not a list');
  const names = new Set();
  for (const entry of entries) {
    const { table, hours, deletedBy, spec } = entry ?? {};
    if (typeof table !== 'string' || !QUALIFIED_NAME.test(table))
      throw new RetentionListError('bad table');
    // Exactly one reason: a period, or the people themselves. Any other word is not a rule.
    if (deletedBy === undefined) {
      if (!Number.isSafeInteger(hours) || hours <= 0) throw new RetentionListError('bad hours');
    } else if (deletedBy !== 'user' || hours !== undefined) {
      throw new RetentionListError('bad deletedBy');
    }
    if (typeof spec !== 'string' || !/^https:\/\/\S+$/.test(spec))
      throw new RetentionListError('bad spec');
    if (names.has(table)) throw new RetentionListError('duplicate table');
    names.add(table);
  }
  return names;
}

export function parseIdentities(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new ReportError('identities: bad line');
    if (map.has(parts[0])) throw new ReportError('identities: duplicate table');
    map.set(parts[0], parts[1]);
  }
  if (map.size === 0) throw new ReportError('identities: no tables');
  return map;
}

export function parseMigration(text) {
  const name = text.trim();
  if (!name || name.includes('\t') || name.includes('\n'))
    throw new ReportError('migration: bad value');
  return name;
}

export function parseCounts(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length !== 2 || !parts[0]) throw new ReportError('counts: bad line');
    if (!/^\d+$/.test(parts[1])) throw new ReportError('counts: not a number');
    map.set(parts[0], Number(parts[1]));
  }
  return map;
}

// The report of container/photo-references.sql: how many people have a picture that leads to an own
// photo which the restored copy does not have. `no-users` is an answer only for a database without
// that table. Everything else, an empty report too, is a failed check and never «none».
export function parsePhotoReferences(text, hasUsers) {
  const value = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!hasUsers && value === 'no-users') return 0;
  if (!hasUsers || !/^\d{1,15}$/.test(value)) throw new ReportError('photo references: bad value');
  return Number(value);
}

// Returns the list of differences; an empty list means the identities match.
export function compareIdentities(source, restored) {
  const problems = [];
  for (const table of source.keys()) {
    if (!restored.has(table)) problems.push(`missing:${table}`);
    else if (restored.get(table) !== source.get(table)) problems.push(`changed:${table}`);
  }
  for (const table of restored.keys()) {
    if (!source.has(table)) problems.push(`extra:${table}`);
  }
  return problems;
}

// Listed tables (retention-tables.mjs) with fewer rows than in the previous good copy. Nothing is
// refused for this; it is only written down.
export function listedDrops(previous, current, listed) {
  return [...listed]
    .map((table) => ({ table, before: previous.get(table) ?? 0, after: current.get(table) ?? 0 }))
    .filter(({ before, after }) => after < before);
}

// Tables whose count fell by more than the threshold against the previous good copy. Tables named in
// `exempt` lose rows by design and are skipped; the full name must match.
export function findDrops(previous, current, percent = DROP_THRESHOLD_PERCENT, exempt = new Set()) {
  const drops = [];
  for (const [table, before] of previous) {
    if (before <= 0 || exempt.has(table)) continue;
    const after = current.get(table) ?? 0;
    if (after * 100 < before * (100 - percent)) drops.push({ table, before, after });
  }
  return drops;
}
