// The parts of scripts/check-production-identity.mjs: the reading of the identity of a database, and the judgement.
import { createHash } from 'node:crypto';
import pg from 'pg';
import { libpqEnv } from '../backup/config.mjs';

const TIMEOUT_MS = 30_000;

export const CONFIRMED = 'production database: confirmed';
export const NOT_PROVEN = 'production database: NOT proven, the migration is not started';

// The three parts of ai_database_identity() of add_picture_budget, which is not there before that migration.
export const IDENTITY_SQL = `SELECT
  (SELECT system_identifier FROM pg_catalog.pg_control_system())::text AS system_identifier,
  (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())::text AS database_oid,
  pg_catalog.current_setting('neon.timeline_id', true) AS timeline_id`;
const PARTS = ['system_identifier', 'database_oid', 'timeline_id'];

// Exactly one row, each part there, and the SHA-256 of `<system_identifier>/<oid>/<timeline>` is the expected one.
export function judge(rows, expectedSha256) {
  if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, line: NOT_PROVEN };
  const [row] = rows;
  const empty = PARTS.filter((part) => typeof row?.[part] !== 'string' || row[part].trim() === '');
  if (empty.length > 0) return { ok: false, line: `${NOT_PROVEN} (empty: ${empty.join(', ')})` };
  const identity = PARTS.map((part) => row[part]).join('/');
  const ok = createHash('sha256').update(identity, 'utf8').digest('hex') === expectedSha256;
  return { ok, line: ok ? CONFIRMED : NOT_PROVEN };
}

// One connection, one query. Nothing is taken from anywhere but the URL: `pg` would fill a missing part from the
// environment or with a local default. libpqEnv refuses what the step of the copy refuses, such as a second host.
export async function readIdentity(url, Client = pg.Client) {
  const parsed = new URL(url ?? '');
  libpqEnv(url);
  if (!/^postgres(ql)?:$/.test(parsed.protocol) || !parsed.hostname || !parsed.username) {
    throw new Error('incomplete URL');
  }
  if (parsed.pathname.length < 2) throw new Error('incomplete URL');
  const client = new Client({
    connectionString: url,
    ssl: true, // unless the URL says otherwise
    connectionTimeoutMillis: TIMEOUT_MS,
    query_timeout: TIMEOUT_MS,
  });
  client.on('error', () => {}); // a connection lost later must not print anything
  try {
    await client.connect();
    return (await client.query(IDENTITY_SQL)).rows;
  } finally {
    client.end().catch(() => {});
  }
}

// Whatever goes wrong with the reading is "not proven", without its reason.
export async function check(read, expectedSha256) {
  try {
    return judge(await read(), expectedSha256);
  } catch {
    return { ok: false, line: NOT_PROVEN };
  }
}
