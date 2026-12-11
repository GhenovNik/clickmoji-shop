import { createHash } from 'node:crypto';

// Restrict the proof to ordinary TCP URLs without alternate connection routing. A Neon
// pooler and the direct host identify the same compute endpoint, even for different roles.
const SAFE_PARAMETERS = new Set([
  'application_name',
  'channel_binding',
  'connect_timeout',
  'pgbouncer',
  'schema',
  'sslmode',
]);

export function databaseTargetSha256(connectionString, database, schema) {
  try {
    const url = new URL(connectionString);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !url.hostname ||
      !database ||
      !schema ||
      decodeURIComponent(url.pathname.slice(1)) !== database ||
      [...url.searchParams].some(
        ([key, value]) =>
          !SAFE_PARAMETERS.has(key) ||
          url.searchParams.getAll(key).length !== 1 ||
          (key === 'schema' && value !== schema)
      )
    )
      return null;

    const host = url.hostname
      .toLowerCase()
      .replace(/^(ep-[a-z0-9-]+)-pooler(?=\.[a-z0-9.-]+\.neon\.tech$)/, '$1');
    return createHash('sha256')
      .update(JSON.stringify(['clickmoji-db-v1', host, url.port || '5432', database, schema]))
      .digest('hex');
  } catch {
    return null;
  }
}

// PostgreSQL 17 prints this field in the LC_ALL=C header, before the TOC entries.
// Keep this proof unavailable for foreign or ambiguous formats and unusual database names.
export function backupDatabaseName(listing) {
  const header = listing.split('\n').slice(0, 4);
  if (header[0] !== ';' || !header[1]?.startsWith('; Archive created at ')) return null;
  return /^;     dbname: ([\w.-]+)$/.exec(header[2] ?? '')?.[1] ?? null;
}
