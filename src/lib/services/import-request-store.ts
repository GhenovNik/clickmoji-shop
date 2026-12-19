import { createHash } from 'node:crypto';
import { IMPORT_REQUEST_TTL_MS } from '@/lib/import-request';
import { sharedRedisConfigured, sharedRedisWithin } from './shared-redis';

// Remembers import requests, so a repeated one neither pays nor gets another answer (AGE-1979,
// FR-10).
//
// request key: the fingerprint of the text and choices, later also the final response.
// parse key:   `started` before the provider is called, then the parse result.
//
// The memory of this server instance always knows its own requests. The shared Redis, when it
// answers, gives the same guarantees to all instances; it never overrules the memory. Without it the
// import works, and a repeat that lands on another instance may pay for a second parse. Duplicate
// rows do not depend on this file at all, their ids come from `importRecordId`.
//
// A parse is claimed only while nobody is known to have started it. "Started, and the rest cannot
// be confirmed" is `unknown`, whatever Redis does in between: the server never calls twice.
//
// An id may come from a clock that is wrong by up to the TTL in either direction, so a record
// lives twice the TTL: it never expires while its id would still be accepted.
const RECORD_MS = 2 * IMPORT_REQUEST_TTL_MS;
const RECORD_SECONDS = RECORD_MS / 1000;
const REDIS_TIMEOUT_MS = 1_000;
const MAX_MEMORY_REQUESTS = 500;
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

type KnownRequest = {
  fingerprint: string;
  /** Redis has a record of it that this instance did not make, so a parse may run elsewhere. */
  elsewhere?: boolean;
  parse?: unknown;
  response?: unknown;
  expiresAt: number;
};
// Answers are large, so only the latest are kept. The other map is never shortened before its
// records expire: forgetting a started call would let it be paid for again. Its entries are tiny,
// and every one costs an AI call, which the hourly and daily limits and the budget bound.
const requests = new Map<string, KnownRequest>();
const startedParses = new Map<string, { fingerprint: string; expiresAt: number }>();

function dropExpired(records: Map<string, { expiresAt: number }>) {
  // A Map keeps the order of insertion, so the first record is the oldest.
  for (const [key, { expiresAt }] of records) {
    if (expiresAt > Date.now()) break;
    records.delete(key);
  }
}

function rememberRequest(key: string, request: Omit<KnownRequest, 'expiresAt'>): KnownRequest {
  const known = { ...request, expiresAt: Date.now() + RECORD_MS };
  requests.delete(key);
  requests.set(key, known);
  dropExpired(requests);
  while (requests.size > MAX_MEMORY_REQUESTS) {
    requests.delete(requests.keys().next().value as string);
  }
  return known;
}

/** For tests: what a repeat meets on another, or restarted, server instance. */
export function forgetImportRequests() {
  requests.clear();
  startedParses.clear();
}

export type OpenedImport =
  { state: 'open' } | { state: 'done'; response: unknown } | { state: 'reused' };

export type ParseClaim<T> =
  | { state: 'claimed' }
  | { state: 'done'; result: T }
  /** Another call was started, or may have been, and its result is not known. */
  | { state: 'unknown' };

export type ImportRequestStore = ReturnType<typeof importRequestStore>;

/** The records of one request while one copy of it is handled. */
export function importRequestStore(userId: string, id: string) {
  const memoryKey = `${userId}:${id}`;
  const requestKey = `import-text:request:${memoryKey}`;
  const parseKey = `import-text:parse:${memoryKey}`;

  // The first failure turns Redis off for the rest of this request, so an unreachable one costs
  // one short wait and not one per step.
  let redisUsable = sharedRedisConfigured();
  /** `undefined` means that Redis gave no usable answer; a missing record reaches `read` as null. */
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
  /** Whether the record was created, existed before, or (`undefined`) nobody can say. */
  const create = (key: string, value: string) =>
    redis(
      (answer) => {
        if (answer !== 'OK' && answer !== null) throw new Error('Unusable answer');
        return answer === 'OK' ? ('created' as const) : ('exists' as const);
      },
      'SET',
      key,
      value,
      'EX',
      RECORD_SECONDS,
      'NX'
    );
  /** The JSON of an existing record. One that is gone or unreadable is `undefined`. */
  const readJson = <T>(key: string, isUsable: (value: unknown) => value is T) =>
    redis(
      (answer): T | undefined => {
        if (answer === null || answer === STARTED) return undefined;
        const value: unknown = typeof answer === 'string' ? JSON.parse(answer) : undefined;
        if (!isUsable(value)) throw new Error('Unusable record');
        return value;
      },
      'GET',
      key
    );

  type StoredRequest = { fingerprint: string; response?: unknown };
  const isStoredRequest = (value: unknown): value is StoredRequest =>
    typeof (value as StoredRequest | null)?.fingerprint === 'string';

  return {
    /** Registers the request before anything is written. */
    async open(fingerprint: string): Promise<OpenedImport> {
      const judge = (record: StoredRequest): OpenedImport => {
        if (record.fingerprint !== fingerprint) return { state: 'reused' };
        return record.response ? { state: 'done', response: record.response } : { state: 'open' };
      };
      dropExpired(requests);
      dropExpired(startedParses);
      const known = requests.get(memoryKey) ?? startedParses.get(memoryKey);
      if (known) return judge(known);
      // Before the first `await`: a concurrent copy on this instance must already find it.
      const own = rememberRequest(memoryKey, { fingerprint });
      if ((await create(requestKey, JSON.stringify({ fingerprint }))) !== 'exists') {
        return { state: 'open' };
      }
      own.elsewhere = true;
      // Unreadable: go on. The rows cannot repeat, and `claimParse` now demands a confirmation.
      const other = await readJson(requestKey, isStoredRequest);
      if (!other) return { state: 'open' };
      Object.assign(own, { fingerprint: other.fingerprint, response: other.response });
      return judge(other);
    },

    /** Only one caller on this instance, and one on all of them with Redis, gets `claimed`. */
    async claimParse<T>(
      fingerprint: string,
      isResult: (value: unknown) => value is T
    ): Promise<ParseClaim<T>> {
      const request = requests.get(memoryKey);
      if (request && isResult(request.parse)) return { state: 'done', result: request.parse };

      if (!startedParses.has(memoryKey)) {
        // Before the first `await`, and kept unless the call is known not to have started.
        startedParses.set(memoryKey, { fingerprint, expiresAt: Date.now() + RECORD_MS });
        const claim = await create(parseKey, STARTED);
        // Without Redis only a request that nobody else is known to have is claimed.
        if (claim === 'created' || (!claim && !request?.elsewhere)) return { state: 'claimed' };
      }
      const result = await readJson(parseKey, isResult);
      if (result === undefined) return { state: 'unknown' };
      if (request) request.parse = result;
      return { state: 'done', result };
    },

    async saveParse(fingerprint: string, result: unknown) {
      const { elsewhere } = requests.get(memoryKey) ?? {};
      rememberRequest(memoryKey, { fingerprint, elsewhere, parse: result });
      await redis(() => undefined, 'SET', parseKey, JSON.stringify(result), 'KEEPTTL', 'XX');
    },

    /** Only for a claim whose provider call never started. */
    async releaseParse() {
      startedParses.delete(memoryKey);
      await redis(() => undefined, 'DEL', parseKey);
    },

    /** Without it a repeat rebuilds the answer from the written rows and the saved parse. */
    async saveResponse(fingerprint: string, response: unknown) {
      rememberRequest(memoryKey, { ...requests.get(memoryKey), fingerprint, response });
      const value = JSON.stringify({ fingerprint, response });
      await redis(() => undefined, 'SET', requestKey, value, 'EX', RECORD_SECONDS);
    },
  };
}
