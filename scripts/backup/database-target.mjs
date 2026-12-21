import { createHash } from 'node:crypto';

// Restrict the proof to a single unambiguous Neon compute endpoint over TCP port 5432 without
// alternate connection routing. A Neon pooler and the direct host identify the same compute
// endpoint, even for different roles. Local, rewritable, IP, multi-host, socket, non-Neon and
// env-redirected addresses deliberately produce no fingerprint.
const SAFE_PARAMETERS = new Set([
  'application_name',
  'channel_binding',
  'connect_timeout',
  'pgbouncer',
  'schema',
  'sslmode',
]);

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const NEON_ENDPOINT_HOST = new RegExp(
  `^(ep-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\\.${DNS_LABEL})+\\.neon\\.tech$`
);
const RAW_HOST_PORT = /^([A-Za-z0-9.-]+)(?::5432)?$/;
const DISALLOWED_CONTROL = /[\s\u0000-\u001f\u007f]/;

// Environment variables that can override host, DNS resolution, service lookup or session routing
// in pg or libpq independently of the DSN text.
const OPAQUE_ROUTING_ENV = ['PGHOSTADDR', 'PGOPTIONS', 'PGSERVICE', 'PGSERVICEFILE'];

function hasConflictingRoutingEnv(env, expectedHost, expectedDatabase) {
  if (!env) return false;
  for (const name of OPAQUE_ROUTING_ENV) {
    const value = env[name];
    if (typeof value === 'string' && value.length > 0) return true;
  }
  const pgHost = env.PGHOST;
  if (typeof pgHost === 'string' && pgHost.length > 0 && pgHost.toLowerCase() !== expectedHost) {
    return true;
  }
  const pgPort = env.PGPORT;
  if (typeof pgPort === 'string' && pgPort.length > 0 && pgPort !== '5432') {
    return true;
  }
  const pgDatabase = env.PGDATABASE;
  if (typeof pgDatabase === 'string' && pgDatabase.length > 0 && pgDatabase !== expectedDatabase) {
    return true;
  }
  return false;
}

/**
 * @param {string} connectionString
 * @param {string} database
 * @param {string} schema
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function databaseTargetSha256(connectionString, database, schema, env = undefined) {
  try {
    if (
      typeof connectionString !== 'string' ||
      !connectionString ||
      !database ||
      !schema ||
      DISALLOWED_CONTROL.test(connectionString) ||
      connectionString.includes('#')
    ) {
      return null;
    }
    const schemeMatch = /^postgres(?:ql)?:\/\//i.exec(connectionString);
    if (!schemeMatch) return null;
    const afterScheme = connectionString.slice(schemeMatch[0].length);
    const authority = afterScheme.split(/[/?]/, 1)[0];
    const atIndex = authority.lastIndexOf('@');
    const hostPort = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
    const hostPortMatch = RAW_HOST_PORT.exec(hostPort);
    if (!hostPortMatch) return null;
    const rawHost = hostPortMatch[1].toLowerCase();

    const url = new URL(connectionString);
    const rawPath = url.pathname.slice(1);
    const decodedDatabase = decodeURIComponent(rawPath);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.hash !== '' ||
      url.hostname !== rawHost ||
      (url.port !== '' && url.port !== '5432') ||
      decodedDatabase !== database ||
      decodedDatabase.includes('/') ||
      decodeURI(rawPath) !== decodedDatabase ||
      [...url.searchParams].some(
        ([key, value]) =>
          !SAFE_PARAMETERS.has(key) ||
          url.searchParams.getAll(key).length !== 1 ||
          (key === 'schema' && value !== schema)
      )
    ) {
      return null;
    }

    const endpointMatch = NEON_ENDPOINT_HOST.exec(rawHost);
    if (!endpointMatch) return null;
    const endpointLabel = endpointMatch[1];
    if (endpointLabel.endsWith('-pooler')) {
      const directLabel = endpointLabel.slice(0, -'-pooler'.length);
      if (
        !/^ep-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(directLabel) ||
        directLabel.endsWith('-pooler')
      ) {
        return null;
      }
    }
    if (hasConflictingRoutingEnv(env, rawHost, database)) return null;

    const host = rawHost.replace(/^(ep-[a-z0-9-]+)-pooler(?=\.[a-z0-9.-]+\.neon\.tech$)/, '$1');
    return createHash('sha256')
      .update(JSON.stringify(['clickmoji-db-v1', host, '5432', database, schema]))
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
