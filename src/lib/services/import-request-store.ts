import { createHash } from 'node:crypto';
import { IMPORT_REQUEST_TTL_MS } from '@/lib/import-request';
import { sharedRedis, sharedRedisConfigured } from './shared-redis';

// Remembers import requests, so a repeated one neither pays nor writes twice (AGE-1979, FR-10).
//
// request key: the fingerprint of the text and choices, later also the final response.
// parse key:   `started` before the provider is called, then the parse result.
//
// An id may come from a clock that is wrong by up to the TTL in either direction, so a record
// lives twice the TTL: it never expires while its id would still be accepted.
const RECORD_SECONDS = (2 * IMPORT_REQUEST_TTL_MS) / 1000;
const STARTED = 'started';

const requestKey = (userId: string, id: string) => `import-text:request:${userId}:${id}`;
const parseKey = (userId: string, id: string) => `import-text:parse:${userId}:${id}`;

const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function importFingerprint(listId: string, text: string, choices: unknown): string {
  return digest(listId, text, JSON.stringify(choices));
}

/** The same id for the same thing of the same request, whichever server handles it. */
export function importRecordId(
  kind: 'item' | 'product',
  request: { userId: string; id: string; fingerprint: string },
  line: number,
  part = 0
): string {
  const { userId, id, fingerprint } = request;
  const hash = digest(kind, userId, id, fingerprint, String(line), String(part));
  return `${kind === 'item' ? 'imi' : 'imp'}${hash.slice(0, 29)}`;
}

export type OpenedImport =
  /** `paid` tells whether the provider may be called for this request. */
  | { state: 'open'; paid: boolean; stored: boolean }
  | { state: 'done'; response: unknown }
  | { state: 'reused' };

/**
 * Registers the request before anything is written. Without the shared store the rules that need
 * no AI still work; a paid call without it is allowed only in development and tests.
 */
export async function openImportRequest(
  userId: string,
  id: string,
  fingerprint: string
): Promise<OpenedImport> {
  if (!sharedRedisConfigured()) {
    return { state: 'open', paid: process.env.NODE_ENV !== 'production', stored: false };
  }
  try {
    const key = requestKey(userId, id);
    const created = await sharedRedis<string | null>(
      'SET',
      key,
      JSON.stringify({ fingerprint }),
      'EX',
      RECORD_SECONDS,
      'NX'
    );
    if (created === 'OK') return { state: 'open', paid: true, stored: true };
    const raw = await sharedRedis<string | null>('GET', key);
    if (!raw) throw new Error('Import request record was lost');
    const record: { fingerprint: string; response?: unknown } = JSON.parse(raw);
    if (record.fingerprint !== fingerprint) return { state: 'reused' };
    if (record.response) return { state: 'done', response: record.response };
    return { state: 'open', paid: true, stored: true };
  } catch {
    console.error('Import request store unavailable');
    return { state: 'open', paid: false, stored: false };
  }
}

/** Best effort: without it a repeat rebuilds the answer from the records and the saved parse. */
export async function saveImportResponse(
  userId: string,
  id: string,
  fingerprint: string,
  response: unknown
) {
  const record = JSON.stringify({ fingerprint, response });
  await sharedRedis('SET', requestKey(userId, id), record, 'EX', RECORD_SECONDS).catch(() =>
    console.error('Import response was not stored')
  );
}

export type ParseClaim<T> =
  | { state: 'claimed' }
  | { state: 'done'; result: T }
  /** Another call was started and its result is not known. */
  | { state: 'unknown' };

/** Only one caller ever gets `claimed`. A store failure throws: then nothing may be called. */
export async function claimImportParse<T>(userId: string, id: string): Promise<ParseClaim<T>> {
  const key = parseKey(userId, id);
  if ((await sharedRedis('SET', key, STARTED, 'EX', RECORD_SECONDS, 'NX')) === 'OK') {
    return { state: 'claimed' };
  }
  const raw = await sharedRedis<string | null>('GET', key);
  return !raw || raw === STARTED
    ? { state: 'unknown' }
    : { state: 'done', result: JSON.parse(raw) };
}

/** A lost write leaves `started`, so a repeat reports the unknown outcome instead of paying. */
export async function saveImportParse(userId: string, id: string, result: unknown) {
  await sharedRedis('SET', parseKey(userId, id), JSON.stringify(result), 'KEEPTTL', 'XX').catch(
    () => console.error('Import parse result was not stored')
  );
}

/** Only for a claim whose provider call never started. */
export async function releaseImportParse(userId: string, id: string) {
  await sharedRedis('DEL', parseKey(userId, id)).catch(() =>
    console.error('Unused import parse claim was not released')
  );
}
