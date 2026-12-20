// The `import_requests` table in memory, with only the queries of import-request-store.ts. Waiting
// for a concurrent copy and the size of stored values are real only in the PostgreSQL tests.

type Row = {
  userId: string;
  requestId: string;
  fingerprint: string;
  written: unknown;
  parseStartedAt: Date | null;
  parse: unknown;
  response: unknown;
  expiresAt: Date;
};
type Key = { userId: string; requestId: string };
type Operation = 'read' | 'write' | 'claim' | 'parse' | 'response' | 'cleanup';

export function createFakeImportRequests() {
  const keyOf = ({ userId, requestId }: Key) => `${userId}:${requestId}`;
  const store = {
    rows: new Map<string, Row>(),
    /** Rejects an operation before it is applied. */
    fail: (_operation: Operation): boolean => false,
  };
  const check = (operation: Operation) => {
    if (store.fail(operation)) throw new Error('import_requests failed');
  };
  const assign = (row: Row, data: Partial<Row>) =>
    store.rows.set(keyOf(row), { ...row, ...structuredClone(data) });

  return {
    store,
    importRequest: {
      findUnique: async ({ where }: { where: { userId_requestId: Key } }) => {
        check('read');
        return structuredClone(store.rows.get(keyOf(where.userId_requestId)) ?? null);
      },
      createMany: async ({
        data: [data],
      }: {
        data: [Pick<Row, keyof Key | 'fingerprint' | 'expiresAt'>];
      }) => {
        check('write');
        if (store.rows.has(keyOf(data))) return { count: 0 };
        assign({ ...data, written: null, parseStartedAt: null, parse: null, response: null }, {});
        return { count: 1 };
      },
      update: async ({ where, data }: { where: { userId_requestId: Key }; data: Partial<Row> }) => {
        assign(store.rows.get(keyOf(where.userId_requestId))!, data);
      },
      updateMany: async ({ where, data }: { where: Key & Partial<Row>; data: Partial<Row> }) => {
        const operation = data.parseStartedAt ? 'claim' : data.parse ? 'parse' : 'response';
        check(operation);
        const row = store.rows.get(keyOf(where));
        if (!row || (operation === 'claim' && row.parseStartedAt)) return { count: 0 };
        assign(row, data);
        return { count: 1 };
      },
    },
    /** The answer of `importStorageFullUntil`. */
    usage: (userId: string, now: Date) => {
      const live = [...store.rows.values()].filter(
        (row) => row.userId === userId && row.expiresAt > now
      );
      const size = (value: unknown) => (value === null ? 0 : JSON.stringify(value).length);
      const sum = live.reduce(
        (total, row) => total + size(row.written) + size(row.parse) + size(row.response),
        0
      );
      const next = live.map((row) => row.expiresAt.getTime()).sort((a, b) => a - b)[0];
      return [
        { steps: BigInt(live.length), bytes: BigInt(sum), next: next ? new Date(next) : null },
      ];
    },
    deleteExpired: (now: Date) => {
      check('cleanup');
      for (const [key, row] of store.rows) if (row.expiresAt < now) store.rows.delete(key);
    },
  };
}
