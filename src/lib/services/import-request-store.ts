import { createHash } from 'node:crypto';
import { IMPORT_REQUEST_TTL_MS } from '@/lib/import-request';
import { sharedRedisConfigured, sharedRedisWithin } from './shared-redis';

// Remembers import requests, so a repeated one neither pays nor gets another answer (AGE-1979,
// FR-10).
//
// request key: the fingerprint of the text and choices, later also the final response.
// parse key:   `started` before the provider is called, then the parse result.
//
// Every record lives in the memory of this server instance, and in the shared Redis when it
// answers. Redis only extends the memory to the other instances: without it the import works and a
// repeat that lands on another instance may pay for a second parse. Duplicate rows do not depend
// on this file at all, their ids come from `importRecordId`.
//
// An id may come from a clock that is wrong by up to the TTL in either direction, so a record
// lives twice the TTL: it never expires while its id would still be accepted.
const RECORD_MS = 2 * IMPORT_REQUEST_TTL_MS;
const RECORD_SECONDS = RECORD_MS / 1000;
const REDIS_TIMEOUT_MS = 1_000;
const MAX_MEMORY_RECORDS = 500;
const STARTED = 'started';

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

const memory = new Map<string, { value: string; expiresAt: number }>();

function recall(key: string): string | undefined {
  const record = memory.get(key);
  if (record && record.expiresAt <= Date.now()) memory.delete(key);
  return memory.get(key)?.value;
}

function remember(key: string, value: string) {
  memory.delete(key);
  memory.set(key, { value, expiresAt: Date.now() + RECORD_MS });
  // A Map keeps the order of insertion, so the first record is the oldest.
  while (memory.size > MAX_MEMORY_RECORDS) memory.delete(memory.keys().next().value as string);
}

/** For tests: what a repeat meets on another, or restarted, server instance. */
export function forgetImportRequests() {
  memory.clear();
}

export type OpenedImport =
  { state: 'open' } | { state: 'done'; response: unknown } | { state: 'reused' };

export type ParseClaim<T> =
  | { state: 'claimed' }
  | { state: 'done'; result: T }
  /** Another call was started and its result is not known. */
  | { state: 'unknown' };

export type ImportRequestStore = ReturnType<typeof importRequestStore>;

/** The records of one request while one copy of it is handled. */
export function importRequestStore(userId: string, id: string) {
  const requestKey = `import-text:request:${userId}:${id}`;
  const parseKey = `import-text:parse:${userId}:${id}`;

  // The first failure turns Redis off for the rest of this request, so an unreachable one costs
  // one short wait and not one per step.
  let redisUsable = sharedRedisConfigured();
  async function redis<T>(read: (value: unknown) => T, ...command: Array<string | number>) {
    if (!redisUsable) return undefined;
    try {
      return read(await sharedRedisWithin<unknown>(REDIS_TIMEOUT_MS, ...command));
    } catch {
      redisUsable = false;
      console.error('Import request store unavailable, using the memory of this instance');
      return undefined;
    }
  }
  /** Creates the record in Redis, or returns the one that another instance has created. */
  async function createOrRead<T>(key: string, value: string, read: (raw: string) => T) {
    const created = await redis((answer) => answer, 'SET', key, value, 'EX', RECORD_SECONDS, 'NX');
    if (created === 'OK') return undefined;
    return redis((answer) => (typeof answer === 'string' ? read(answer) : undefined), 'GET', key);
  }

  type Record = { fingerprint: string; response?: unknown };
  const readRecord = (raw: string): Record => {
    const record: Partial<Record> | null = JSON.parse(raw);
    if (typeof record?.fingerprint !== 'string') throw new Error('Unusable import record');
    return { fingerprint: record.fingerprint, response: record.response };
  };

  return {
    /** Registers the request before anything is written. */
    async open(fingerprint: string): Promise<OpenedImport> {
      const judge = (record: Record): OpenedImport => {
        if (record.fingerprint !== fingerprint) return { state: 'reused' };
        return record.response ? { state: 'done', response: record.response } : { state: 'open' };
      };
      const known = recall(requestKey);
      if (known) return judge(readRecord(known));
      const own = JSON.stringify({ fingerprint });
      // Before the first `await`: a concurrent copy on this instance must already find it.
      remember(requestKey, own);
      const other = await createOrRead(requestKey, own, readRecord);
      if (!other) return { state: 'open' };
      remember(requestKey, JSON.stringify(other));
      return judge(other);
    },

    /** Only one caller on this instance, and one on all of them with Redis, gets `claimed`. */
    async claimParse<T>(): Promise<ParseClaim<T>> {
      const known = recall(parseKey);
      if (known) {
        return known === STARTED
          ? { state: 'unknown' }
          : { state: 'done', result: JSON.parse(known) };
      }
      remember(parseKey, STARTED);
      const other = await createOrRead(parseKey, STARTED, (raw): ParseClaim<T> =>
        raw === STARTED ? { state: 'unknown' } : { state: 'done', result: JSON.parse(raw) }
      );
      if (!other) return { state: 'claimed' };
      // Another instance owns the call, and may still finish it: ask Redis again next time.
      memory.delete(parseKey);
      return other;
    },

    async saveParse(result: unknown) {
      const value = JSON.stringify(result);
      remember(parseKey, value);
      await redis(() => undefined, 'SET', parseKey, value, 'KEEPTTL', 'XX');
    },

    /** Only for a claim whose provider call never started. */
    async releaseParse() {
      memory.delete(parseKey);
      await redis(() => undefined, 'DEL', parseKey);
    },

    /** Without it a repeat rebuilds the answer from the written rows and the saved parse. */
    async saveResponse(fingerprint: string, response: unknown) {
      const value = JSON.stringify({ fingerprint, response });
      remember(requestKey, value);
      await redis(() => undefined, 'SET', requestKey, value, 'EX', RECORD_SECONDS);
    },
  };
}
