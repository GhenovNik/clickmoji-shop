import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { IMPORT_REQUEST_TTL_MS } from '@/lib/import-request';
import { sharedRedisConfigured, sharedRedisWithin } from './shared-redis';

// Remembers import requests, so a repeated one neither pays nor gets another answer (AGE-1979,
// FR-10).
//
// request key: the fingerprint of the text and choices, then also what was written before the AI
//              step, and in the end the final response instead of it.
// parse key:   `started` before the provider is called, then the parse result. It has the
//              fingerprint in it, so a text accepted while Redis was away never gets another's parse.
//
// The memory of this server instance always knows its own requests. The shared Redis, when it
// answers, gives the same guarantees to all instances; it never overrules the memory. Without it the
// import works, and a repeat that lands on another instance may pay for a second parse. Duplicate
// rows do not depend on this file at all, their ids come from `importRecordId`.
//
// The memory forgets nothing before its time: a forgotten request could be answered differently or
// write once more. Its growth is stopped by refusing new requests of a user who has too many live
// ones.
//
// Nobody acts on a request before it is admitted: all copies on this instance wait for one decision,
// because Redis may still report another text or a finished answer.
//
// A parse is claimed only while nobody is known to have started it. "Started, and the rest cannot
// be confirmed" is `unknown`, whatever Redis does in between: the server never calls twice.
//
// An id may come from a clock that is wrong by up to the TTL in either direction, so a record
// lives twice the TTL: it never expires while its id would still be accepted.
const RECORD_MS = 2 * IMPORT_REQUEST_TTL_MS;
const RECORD_SECONDS = RECORD_MS / 1000;
const REDIS_TIMEOUT_MS = 1_000;
// How much one user may keep here at a time. A press in the import window is a request of 0.2 KB, a
// list of 30 lines takes about 30 KB, and the largest text allowed with 10 cards for every line up to
// 1 MB (25 MB before packing). Ordinary use stays far below both limits.
// The bytes are a soft threshold for admitting a new request, not a hard bound of the memory: nothing
// is reserved, so the answers of requests admitted before may still take the user above it.
export const MAX_LIVE_IMPORTS_PER_USER = 1_000;
export const MAX_LIVE_IMPORT_BYTES_PER_USER = 16 * 1024 * 1024;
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

/** Large answers repeat the same cards, so a window of 16 MB packs them 4 to 90 times. */
function pack(value: unknown): Buffer {
  const { BROTLI_PARAM_QUALITY, BROTLI_PARAM_LGWIN } = constants;
  const packed = brotliCompressSync(JSON.stringify(value), {
    params: { [BROTLI_PARAM_QUALITY]: 4, [BROTLI_PARAM_LGWIN]: 24 },
  });
  // A copy: zlib returns a small result as a view that keeps its whole 16 KB chunk alive.
  return Buffer.from(packed);
}
const unpack = (packed: Buffer): unknown => JSON.parse(brotliDecompressSync(packed).toString());

type KnownRequest = {
  userId: string;
  fingerprint: string;
  expiresAt: number;
  /** Runs until Redis has confirmed or corrected this record; tells whether Redis is usable. */
  admission?: Promise<boolean>;
  /** Redis has a record of it that this instance did not make, so a parse may run elsewhere. */
  elsewhere?: true;
  /** The provider was called, here or elsewhere, or that cannot be ruled out. */
  parseStarted?: true;
  /** What was written before the AI step; a repeat must not write it again. */
  written?: Buffer;
  /** The running write, the other copies wait for it; tells whether Redis is usable. */
  writing?: Promise<boolean>;
  parse?: Buffer;
  response?: Buffer;
};
const requests = new Map<string, KnownRequest>();
const usage = new Map<string, { requests: number; bytes: number }>();

/** Replaces the stored parts of a request and keeps the count of its user's bytes right. */
function store(request: KnownRequest, parts: Pick<KnownRequest, 'written' | 'parse' | 'response'>) {
  const size = () =>
    [request.written, request.parse, request.response].reduce(
      (sum, part) => sum + (part?.length ?? 0),
      0
    );
  const before = size();
  Object.assign(request, parts);
  const used = usage.get(request.userId);
  if (used) used.bytes += size() - before;
}

function forget(key: string, request: KnownRequest) {
  store(request, { written: undefined, parse: undefined, response: undefined });
  requests.delete(key);
  const used = usage.get(request.userId);
  if (used && (used.requests -= 1) === 0) usage.delete(request.userId);
}

function forgetExpired() {
  // All records live equally long and a Map keeps the order of insertion: the oldest come first.
  for (const [key, request] of requests) {
    if (request.expiresAt > Date.now()) break;
    forget(key, request);
  }
}

/** For tests: what a repeat meets on another, or restarted, server instance. */
export function forgetImportRequests() {
  requests.clear();
  usage.clear();
}

export type OpenedImport =
  | { state: 'open' }
  | { state: 'done'; response: unknown }
  | { state: 'reused' }
  /** The user has too many live requests; this one was not registered. */
  | { state: 'limited'; resetAt: number };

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
  let parseKey = ''; // Set by `open`, which every copy calls first.

  // The first failure turns Redis off for the rest of this copy and for the copies that waited for
  // the same step, so an unreachable one costs one short wait and not one per step or copy.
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

  type StoredRequest = { fingerprint: string; written?: unknown; response?: unknown };
  const isStoredRequest = (value: unknown): value is StoredRequest =>
    typeof (value as StoredRequest | null)?.fingerprint === 'string';
  const saveRequest = (record: StoredRequest) =>
    redis(() => undefined, 'SET', requestKey, JSON.stringify(record), 'EX', RECORD_SECONDS);

  /** Takes over what another instance has done for this request. */
  function learn(request: KnownRequest, { written, response }: StoredRequest) {
    request.elsewhere = true;
    if (response) store(request, { written: undefined, response: pack(response) });
    else if (written) store(request, { written: pack(written) });
  }

  /** Registers the new record in Redis, or corrects it by the one that is already there. */
  async function admit(own: KnownRequest) {
    try {
      const { fingerprint } = own;
      if ((await create(requestKey, JSON.stringify({ fingerprint }))) === 'exists') {
        own.elsewhere = true;
        // Unreadable: go on. The rows cannot repeat, and `claimParse` now demands a confirmation.
        const other = await readJson(requestKey, isStoredRequest);
        if (other) {
          own.fingerprint = other.fingerprint;
          learn(own, other);
        }
      }
      return redisUsable;
    } catch (error) {
      // Not a failure of Redis. Nothing was decided, so the next attempt starts from the beginning.
      forget(memoryKey, own);
      throw error;
    } finally {
      own.admission = undefined;
    }
  }

  /** Writes, unless another instance has done it since this copy was admitted. */
  async function writeUnlessWritten(request: KnownRequest, write: () => Promise<unknown>) {
    try {
      const other = await readJson(requestKey, isStoredRequest);
      // The id was used for another text while Redis did not answer: that record is not ours.
      if (other && other.fingerprint !== request.fingerprint) redisUsable = false;
      else if (other?.written || other?.response) learn(request, other);
      if (!request.written && !request.response) {
        const written = await write();
        store(request, { written: pack(written) });
        // Before anyone answers: the person may remove a row as soon as they see it.
        await saveRequest({ fingerprint: request.fingerprint, written });
      }
      return redisUsable;
    } finally {
      request.writing = undefined;
    }
  }

  return {
    /** Registers the request before anything is written. */
    async open(fingerprint: string): Promise<OpenedImport> {
      parseKey = `import-text:parse:${memoryKey}:${fingerprint}`;
      forgetExpired();
      let request = requests.get(memoryKey);
      if (!request) {
        const used = usage.get(userId) ?? { requests: 0, bytes: 0 };
        if (
          used.requests >= MAX_LIVE_IMPORTS_PER_USER ||
          used.bytes >= MAX_LIVE_IMPORT_BYTES_PER_USER
        ) {
          const oldest = [...requests.values()].find((other) => other.userId === userId);
          return { state: 'limited', resetAt: oldest?.expiresAt ?? Date.now() };
        }
        // Before the first `await`: a concurrent copy on this instance must already find it.
        request = { userId, fingerprint, expiresAt: Date.now() + RECORD_MS };
        requests.set(memoryKey, request);
        used.requests += 1;
        usage.set(userId, used);
        request.admission = admit(request);
      }
      if (request.admission && !(await request.admission)) redisUsable = false;
      // Every copy compares its own text, and only with the admitted one.
      if (request.fingerprint !== fingerprint) return { state: 'reused' };
      return request.response
        ? { state: 'done', response: unpack(request.response) }
        : { state: 'open' };
    },

    /** What an earlier attempt has written; the person may have changed the list since then. */
    written<T>(): T | undefined {
      const packed = requests.get(memoryKey)?.written;
      return packed && (unpack(packed) as T);
    },

    /**
     * Writes once for all copies. Gives what was written, by whichever copy, or the answer if one
     * has finished meanwhile. A failed write may be tried again.
     */
    async writeOnce<T>(
      write: () => Promise<T>
    ): Promise<{ written: T } | { written?: undefined; response: unknown }> {
      const request = requests.get(memoryKey);
      if (!request) return { written: await write() };
      if (!request.written && !request.response) {
        request.writing ??= writeUnlessWritten(request, write);
        if (!(await request.writing)) redisUsable = false;
      }
      return request.response
        ? { response: unpack(request.response) }
        : { written: unpack(request.written!) as T };
    },

    /** Only one caller on this instance, and one on all of them with Redis, gets `claimed`. */
    async claimParse<T>(isResult: (value: unknown) => value is T): Promise<ParseClaim<T>> {
      const request = requests.get(memoryKey);
      if (request?.parse) return { state: 'done', result: unpack(request.parse) as T };
      // Only a request that outlived its record gets here without one; its id is refused by now.
      if (!request) return { state: 'unknown' };

      if (!request.parseStarted) {
        // Before the first `await`, and kept unless the call is known not to have started.
        request.parseStarted = true;
        const claim = await create(parseKey, STARTED);
        // Without Redis only a request that nobody else is known to have is claimed.
        if (claim === 'created' || (!claim && !request.elsewhere)) return { state: 'claimed' };
      }
      const result = await readJson(parseKey, isResult);
      if (result === undefined) return { state: 'unknown' };
      store(request, { parse: pack(result) });
      return { state: 'done', result };
    },

    async saveParse(result: unknown) {
      const request = requests.get(memoryKey);
      if (request) store(request, { parse: pack(result) });
      await redis(() => undefined, 'SET', parseKey, JSON.stringify(result), 'KEEPTTL', 'XX');
    },

    /** Only for a claim whose provider call never started. */
    async releaseParse() {
      delete requests.get(memoryKey)?.parseStarted;
      await redis(() => undefined, 'DEL', parseKey);
    },

    /** Without it a repeat rebuilds the answer from the written rows and the saved parse. */
    async saveResponse(fingerprint: string, response: unknown) {
      const request = requests.get(memoryKey);
      // The first answer stays. It replaces `written`, but a copy on its way to `claimParse` still
      // needs the parse.
      if (request && !request.response) {
        store(request, { written: undefined, response: pack(response) });
      }
      await saveRequest({ fingerprint, response });
    },
  };
}
