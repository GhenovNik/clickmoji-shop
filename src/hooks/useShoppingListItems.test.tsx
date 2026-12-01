import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect, type ReactNode } from 'react';
import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
  useQueryClient,
} from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { useSession } from 'next-auth/react';
import { messages } from '@/i18n/messages';
import { queryKeys } from '@/lib/query-keys';
import { useShoppingListItems, type Item, type ListData } from './useShoppingListItems';
import { useImportListText } from './useListMutations';
import { purchaseIntentStore } from './purchaseIntent';
import Providers, { useRequestSessionRefresh } from '@/components/Providers';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const makeListData = (): ListData => ({
  id: 'list-1',
  name: 'Список',
  items: [
    {
      id: 'item-1',
      isPurchased: false,
      note: null,
      product: {
        id: 'prod-1',
        name: 'Молоко',
        emoji: '🥛',
        isCustom: false,
        imageUrl: null,
        category: { name: 'Молочные продукты', emoji: '🧀', order: 1 },
      },
      variant: null,
    },
    {
      id: 'item-2',
      isPurchased: true,
      note: null,
      product: {
        id: 'prod-2',
        name: 'Хлеб',
        emoji: '🍞',
        isCustom: false,
        imageUrl: null,
        category: { name: 'Выпечка', emoji: '🥐', order: 2 },
      },
      variant: null,
    },
  ],
});

type JournalEntry = { method: string; url: string; body: unknown };
type Queued =
  | { kind: 'reject'; error: unknown }
  | { kind: 'respond'; status: number; body: string | null }
  // Held until the test releases it; the released entry is then served as usual.
  | { kind: 'gate'; gate: Promise<Queued> }
  // Serve through the default handler (GET returns the current server state).
  | { kind: 'serve' };

const LIST_URL = '/api/lists/list-1';
const SESSION_URL = '/api/auth/session';
const PUT_URL = '/api/lists/list-1/items/item-1';
const ITEM2_URL = '/api/lists/list-1/items/item-2';
const HISTORY_URL = '/api/history';
const IMPORT_URL = '/api/lists/import-text';
const SERVER_NOTE = 'заметка с сервера';
const SERVE: Queued = { kind: 'serve' };

let serverState: ListData;
let journal: JournalEntry[];
let queues: Map<string, Queued[]>;
let queryClient: QueryClient;
let rollbackWitness: ListData | undefined;
let setQueryDataSpy: ReturnType<typeof vi.spyOn>;
let invalidateSpy: ReturnType<typeof vi.spyOn>;

const key = (method: string, url: string) => `${method} ${url}`;

function enqueue(method: string, url: string, queued: Queued[]) {
  queues.set(key(method, url), [...(queues.get(key(method, url)) ?? []), ...queued]);
}

// Holds the next request to `method url` until the test releases it.
function holdNext(method: string, url: string) {
  let release!: (queued: Queued) => void;
  const gate = new Promise<Queued>((resolve) => {
    release = resolve;
  });
  enqueue(method, url, [{ kind: 'gate', gate }]);
  return (queued: Queued = SERVE) => release(queued);
}

const putReject = (): Queued => ({ kind: 'reject', error: new TypeError('fetch failed') });
const putRespond = (status: number, body: string | null): Queued => ({
  kind: 'respond',
  status,
  body,
});

const methodJournal = (method: string) => journal.filter((entry) => entry.method === method);
const putJournal = () => methodJournal('PUT');
const deleteUrls = () => methodJournal('DELETE').map((entry) => entry.url);
const getCount = () => methodJournal('GET').length;
const noteWrites = () =>
  putJournal().filter(
    (entry) => typeof entry.body === 'object' && entry.body !== null && 'note' in entry.body
  );

function applyServerWrite(method: string, url: string, body: unknown, status: number) {
  const itemId = /\/items\/([^/]+)$/.exec(url)?.[1];
  if (!itemId) return;
  if (method === 'PUT' && status >= 200 && status < 300 && body && typeof body === 'object') {
    const patch = body as { isPurchased?: unknown };
    if (typeof patch.isPurchased === 'boolean') {
      const isPurchased = patch.isPurchased;
      serverState = {
        ...serverState,
        items: serverState.items.map((item) =>
          item.id === itemId ? { ...item, isPurchased } : item
        ),
      };
    }
  }
  if (method === 'DELETE' && status >= 200 && status < 300) {
    serverState = {
      ...serverState,
      items: serverState.items.filter((item) => item.id !== itemId),
    };
  }
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      let body: unknown = null;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      journal.push({ method, url, body });

      let next = queues.get(key(method, url))?.shift();
      while (next?.kind === 'gate') next = await next.gate;
      if (next?.kind === 'serve') next = undefined;
      if (next?.kind === 'reject') {
        throw next.error;
      }
      if (next?.kind === 'respond') {
        applyServerWrite(method, url, body, next.status);
        return new Response(next.body, { status: next.status });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify(serverState), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    })
  );
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </NextIntlClientProvider>
  );
}

const step = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function renderList() {
  const rendered = renderHook(() => useShoppingListItems('list-1'), { wrapper });
  await step(0);
  rollbackWitness = queryClient.getQueryData<ListData>(queryKeys.list('list-1'));
  return rendered;
}

function startToggle(result: { current: { togglePurchased: (itemId: string) => Promise<void> } }) {
  return result.current.togglePurchased('item-1').catch((error: unknown) => error);
}

const settle = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  );

function currentItem(itemId = 'item-1') {
  const data = queryClient.getQueryData<ListData>(queryKeys.list('list-1'));
  const item = data?.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`item ${itemId} not in cache`);
  return item;
}

const hasItem = (itemId = 'item-1') =>
  queryClient
    .getQueryData<ListData>(queryKeys.list('list-1'))
    ?.items.some((candidate) => candidate.id === itemId) ?? false;

function setServerItem(itemId: string, patch: Partial<Item>) {
  serverState = {
    ...serverState,
    items: serverState.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)),
  };
}

function spyDialogs() {
  return {
    alert: vi.spyOn(window, 'alert').mockImplementation(() => undefined),
    confirm: vi.spyOn(window, 'confirm').mockReturnValue(true),
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
  };
}

const rollbackCount = () =>
  setQueryDataSpy.mock.calls.filter((call: unknown) => {
    const [queryKey, value] = call as [readonly unknown[], unknown];
    return Array.isArray(queryKey) && queryKey[0] === 'list' && value === rollbackWitness;
  }).length;

beforeEach(() => {
  vi.useFakeTimers();
  serverState = makeListData();
  journal = [];
  queues = new Map();
  onlineManager.setOnline(true);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } },
  });
  setQueryDataSpy = vi.spyOn(queryClient, 'setQueryData');
  invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
  stubFetch();
});

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

describe('togglePurchased retry/ACK contract (N1)', () => {
  it('AC-1: four transport rejects keep the optimistic value until the terminal reload settles; no snapshot restore', async () => {
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putReject(), putReject()]);
    const { result } = await renderList();
    const releaseReload = holdNext('GET', LIST_URL);
    const done = startToggle(result);

    await step(0);
    expect(putJournal()).toHaveLength(1);
    expect(currentItem().isPurchased).toBe(true);

    await step(999);
    expect(putJournal()).toHaveLength(1);
    await step(1);
    expect(putJournal()).toHaveLength(2);
    expect(currentItem().isPurchased).toBe(true);

    await step(1999);
    expect(putJournal()).toHaveLength(2);
    await step(1);
    expect(putJournal()).toHaveLength(3);
    expect(currentItem().isPurchased).toBe(true);

    await step(3999);
    expect(putJournal()).toHaveLength(3);
    await step(1);
    expect(putJournal()).toHaveLength(4);

    await step(10_000);
    expect(putJournal()).toHaveLength(4);
    // Held terminal witness: the reload is in flight, so the value is still the optimistic one
    // and the cache was never set back to the pre-toggle snapshot.
    expect.soft(currentItem().isPurchased).toBe(true);
    expect.soft(rollbackCount()).toBe(0);

    setServerItem('item-1', { note: SERVER_NOTE });
    expect(serverState.items[0].isPurchased).toBe(false);
    const getsBeforeRelease = getCount();
    releaseReload();
    await done;
    expect(getsBeforeRelease).toBeGreaterThan(1);
    for (const entry of putJournal()) {
      expect(entry.body).toEqual({ isPurchased: true });
    }
    // Distinct final GET marker: the note exists only on the server, not in the snapshot.
    expect(currentItem().isPurchased).toBe(true);
    expect(currentItem().note).toBe(SERVER_NOTE);
    expect.soft(rollbackCount()).toBe(0);

    await step(10_000);
    expect(putJournal()).toHaveLength(4);
  });

  it('AC-2: two transport rejects then 200 with valid JSON confirm delivery; exactly 3 PUTs and no rollback', async () => {
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putRespond(200, '{"isPurchased":true}')]);
    const { result } = await renderList();
    const done = startToggle(result);

    await step(0);
    await step(1000);
    await step(2000);
    await step(10_000);

    expect(putJournal()).toHaveLength(3);
    expect(rollbackCount()).toBe(0);
    expect(currentItem().isPurchased).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.list('list-1') }),
      // Ordinary refresh after a write: it must not cancel a running read (AGE-1649).
      expect.objectContaining({ cancelRefetch: false })
    );

    await done;
    expect(putJournal()).toHaveLength(3);

    await step(10_000);
    expect(putJournal()).toHaveLength(3);
  });

  it.each([
    {
      name: 'AC-3a: 200 with an unparsable JSON body after two rejects is still an ACK',
      queue: [putReject(), putReject(), putRespond(200, '{"isPurchased":')],
      expectedPuts: 3,
    },
    {
      name: 'AC-3b: 204 No Content after one reject is still an ACK',
      queue: [putReject(), putRespond(204, null)],
      expectedPuts: 2,
    },
    {
      name: 'AC-3c: 201 Created with JSON after one reject is still an ACK',
      queue: [putReject(), putRespond(201, '{"isPurchased":true}')],
      expectedPuts: 2,
    },
    {
      name: 'AC-3d: 205 Reset Content after one reject is still an ACK',
      queue: [putReject(), putRespond(205, null)],
      expectedPuts: 2,
    },
  ])('$name', async ({ queue, expectedPuts }) => {
    enqueue('PUT', PUT_URL, queue);
    const { result } = await renderList();
    const done = startToggle(result);

    await step(0);
    await step(1000);
    await step(2000);
    await step(10_000);

    expect(putJournal()).toHaveLength(expectedPuts);
    expect(rollbackCount()).toBe(0);
    expect(currentItem().isPurchased).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.list('list-1') }),
      // Ordinary refresh after a write: it must not cancel a running read (AGE-1649).
      expect.objectContaining({ cancelRefetch: false })
    );

    await done;

    await step(10_000);
    expect(putJournal()).toHaveLength(expectedPuts);
  });

  it.each([
    { name: 'transport TypeError', queued: () => putReject() },
    { name: 'HTTP 408', queued: () => putRespond(408, 'request timeout') },
    { name: 'HTTP 429', queued: () => putRespond(429, 'rate limited') },
    { name: 'HTTP 500', queued: () => putRespond(500, 'internal error') },
    { name: 'HTTP 503', queued: () => putRespond(503, 'service unavailable') },
  ])(
    'AC-4 retryable: $name exhausts the budget of 4 PUTs; the terminal reload retains the optimistic value',
    async ({ queued }) => {
      enqueue('PUT', PUT_URL, [queued(), queued(), queued(), queued()]);
      const { result } = await renderList();
      const releaseReload = holdNext('GET', LIST_URL);
      const done = startToggle(result);

      await step(0);
      await step(1000);
      await step(2000);
      await step(4000);
      await step(10_000);

      expect(putJournal()).toHaveLength(4);
      expect.soft(currentItem().isPurchased).toBe(true);
      expect.soft(rollbackCount()).toBe(0);

      setServerItem('item-1', { note: SERVER_NOTE });
      expect(serverState.items[0].isPurchased).toBe(false);
      releaseReload();
      await done;

      expect(currentItem().note).toBe(SERVER_NOTE);
      expect(currentItem().isPurchased).toBe(true);
      expect(result.current.isCompleteDisabled).toBe(true);
      await settle(result.current.completeList());
      expect(
        journal.filter((entry) => entry.url === HISTORY_URL && entry.method === 'POST')
      ).toHaveLength(0);
      expect.soft(rollbackCount()).toBe(0);

      await step(10_000);
      expect(putJournal()).toHaveLength(4);
    }
  );

  it.each([
    { name: 'HTTP 400', status: 400 },
    { name: 'HTTP 401', status: 401 },
    { name: 'HTTP 403', status: 403 },
    { name: 'HTTP 404', status: 404 },
    { name: 'HTTP 422', status: 422 },
    { name: 'HTTP 302 (fail-closed, out of class)', status: 302 },
  ])(
    'AC-4 permanent: $name yields exactly one PUT, no retry, and the terminal reload replaces the optimistic value',
    async ({ status }) => {
      enqueue('PUT', PUT_URL, [putRespond(status, 'error')]);
      const { result } = await renderList();
      const releaseReload = holdNext('GET', LIST_URL);
      const done = startToggle(result);

      await step(0);
      await step(10_000);

      expect(putJournal()).toHaveLength(1);
      expect.soft(currentItem().isPurchased).toBe(false);
      expect.soft(rollbackCount()).toBe(0);

      setServerItem('item-1', { note: SERVER_NOTE });
      releaseReload();
      await done;

      expect(putJournal()).toHaveLength(1);
      expect(currentItem().note).toBe(SERVER_NOTE);
      expect.soft(rollbackCount()).toBe(0);
    }
  );

  it.each([
    { name: 'HTTP 200 with valid JSON', respond: () => putRespond(200, '{"isPurchased":true}') },
    { name: 'HTTP 201 with JSON', respond: () => putRespond(201, '{"isPurchased":true}') },
    { name: 'HTTP 204 No Content', respond: () => putRespond(204, null) },
  ])(
    'AC-4 success: $name is an ACK; the cycle ends without retry or rollback',
    async ({ respond }) => {
      enqueue('PUT', PUT_URL, [respond()]);
      const { result } = await renderList();
      const done = startToggle(result);

      await step(0);
      await step(10_000);

      expect(putJournal()).toHaveLength(1);
      expect(rollbackCount()).toBe(0);
      expect(currentItem().isPurchased).toBe(true);
      expect(invalidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: queryKeys.list('list-1') }),
        // Ordinary refresh after a write: it must not cancel a running read (AGE-1649).
        expect.objectContaining({ cancelRefetch: false })
      );

      await done;
    }
  );

  it('AC-5: first reject pauses offline during backoff; online resumes the same cycle with the remaining budget', async () => {
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putReject(), putReject()]);
    const { result } = await renderList();
    const releaseReload = holdNext('GET', LIST_URL);
    const done = startToggle(result);

    await step(0);
    expect(putJournal()).toHaveLength(1);

    act(() => onlineManager.setOnline(false));
    await step(1000);
    expect(putJournal()).toHaveLength(1);
    await step(10_000);
    expect(putJournal()).toHaveLength(1);
    expect(currentItem().isPurchased).toBe(true);
    expect(rollbackCount()).toBe(0);

    await act(async () => {
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(putJournal()).toHaveLength(2);

    await step(1999);
    expect(putJournal()).toHaveLength(2);
    await step(1);
    expect(putJournal()).toHaveLength(3);

    await step(3999);
    expect(putJournal()).toHaveLength(3);
    await step(1);
    expect(putJournal()).toHaveLength(4);

    await step(10_000);
    expect(putJournal()).toHaveLength(4);
    expect.soft(currentItem().isPurchased).toBe(true);
    expect.soft(rollbackCount()).toBe(0);

    setServerItem('item-1', { note: SERVER_NOTE });
    releaseReload();
    await done;
    expect(putJournal()).toHaveLength(4);
    expect(currentItem().note).toBe(SERVER_NOTE);
    expect(currentItem().isPurchased).toBe(true);
    expect.soft(rollbackCount()).toBe(0);
  });

  it.each([
    { name: 'transport reject then HTTP 401', second: () => putRespond(401, 'unauthorized') },
    { name: 'transport reject then HTTP 302', second: () => putRespond(302, 'redirect') },
  ])(
    'FR-1 neighbor: $name — exactly two PUTs with the same body, the terminal reload replaces the optimistic value, no extra PUT',
    async ({ second }) => {
      enqueue('PUT', PUT_URL, [putReject(), second()]);
      const { result } = await renderList();
      const releaseReload = holdNext('GET', LIST_URL);
      const done = startToggle(result);

      await step(0);
      await step(1000);
      await step(10_000);

      expect(putJournal()).toHaveLength(2);
      for (const entry of putJournal()) {
        expect(entry.body).toEqual({ isPurchased: true });
      }
      expect.soft(currentItem().isPurchased).toBe(false);
      expect.soft(rollbackCount()).toBe(0);

      setServerItem('item-1', { note: SERVER_NOTE });
      releaseReload();
      await done;
      expect(putJournal()).toHaveLength(2);
      expect(currentItem().note).toBe(SERVER_NOTE);
    }
  );
});

describe('row lock and terminal reload (AGE-1649)', () => {
  it('AC-1: a second same-tick toggle queues behind the first PUT', async () => {
    const releasePut = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
    const { result } = await renderList();

    const first = startToggle(result);
    const second = settle(result.current.togglePurchased('item-1'));
    await step(0);

    expect(putJournal()).toHaveLength(1);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([first, second]);
    });
    expect(putJournal()).toHaveLength(2);
  });

  it('AC-1: removing a row whose PUT is in flight sends no DELETE', async () => {
    const releasePut = holdNext('PUT', PUT_URL);
    const { result } = await renderList();

    const first = startToggle(result);
    await step(0);
    const removal = settle(result.current.removeItem('item-1'));
    await step(0);

    expect(methodJournal('DELETE')).toHaveLength(0);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([first, removal]);
    });
  });

  it('AC-1: a note save on a row whose PUT is in flight sends no note PUT', async () => {
    const releasePut = holdNext('PUT', PUT_URL);
    const { result } = await renderList();

    const first = startToggle(result);
    await step(0);
    const noteSave = settle(result.current.updateNote('item-1', 'срочно'));
    await step(0);

    expect(noteWrites()).toHaveLength(0);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([first, noteSave]);
    });
  });

  it('AC-1: clear-all while a row is busy sends no DELETE for any row', async () => {
    spyDialogs();
    const releasePut = holdNext('PUT', PUT_URL);
    const { result } = await renderList();

    const first = startToggle(result);
    await step(0);
    const clear = settle(result.current.clearAll());
    await step(0);

    expect(methodJournal('DELETE')).toHaveLength(0);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([first, clear]);
    });
  });

  it('AC-1 neighbour: a row that is not busy still accepts its own toggle while another row is in flight', async () => {
    const releasePut = holdNext('PUT', PUT_URL);
    enqueue('PUT', ITEM2_URL, [putRespond(200, '{"isPurchased":false}')]);
    const { result } = await renderList();

    const first = startToggle(result);
    await step(0);
    const neighbour = settle(result.current.togglePurchased('item-2'));
    await step(0);

    expect(
      journal.filter((entry) => entry.url === ITEM2_URL && entry.method === 'PUT')
    ).toHaveLength(1);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([first, neighbour]);
    });
  });

  it('AC-6: during a clear-all batch a second clear-all, a toggle and a remove of a batch row send no requests', async () => {
    const dialogs = spyDialogs();
    const releaseFirstDelete = holdNext('DELETE', PUT_URL);
    enqueue('DELETE', ITEM2_URL, [putRespond(200, '{}')]);
    const { result } = await renderList();

    const firstClear = settle(result.current.clearAll());
    await step(0);
    expect(deleteUrls()).toEqual([PUT_URL]);

    const secondClear = settle(result.current.clearAll());
    const toggleBatchRow = settle(result.current.togglePurchased('item-2'));
    const removeBatchRow = settle(result.current.removeItem('item-2'));
    await step(0);

    expect(deleteUrls()).toEqual([PUT_URL]);
    expect(putJournal()).toHaveLength(0);

    await act(async () => {
      releaseFirstDelete(putRespond(200, '{}'));
      await Promise.all([firstClear, secondClear, toggleBatchRow, removeBatchRow]);
    });
  });

  it('AC-6: a clear-all batch of two rows reserves both rows and issues the DELETEs one at a time', async () => {
    const dialogs = spyDialogs();
    const releaseFirstDelete = holdNext('DELETE', PUT_URL);
    enqueue('DELETE', ITEM2_URL, [putRespond(200, '{}')]);
    const { result } = await renderList();
    const getsBefore = getCount();

    const clear = settle(result.current.clearAll());
    await step(0);

    expect(deleteUrls()).toEqual([PUT_URL]);
    const toggleSecond = settle(result.current.togglePurchased('item-2'));
    await step(0);
    expect(putJournal()).toHaveLength(0);

    await act(async () => {
      releaseFirstDelete(putRespond(200, '{}'));
      await Promise.all([clear, toggleSecond]);
    });
    expect(dialogs.alert).toHaveBeenCalledTimes(0);
    expect(getCount() - getsBefore).toBe(1);
  });

  it('AC-6 all success: a 404 on the first row counts as success; the batch ends with one final refresh only', async () => {
    const dialogs = spyDialogs();
    const releaseFirstDelete = holdNext('DELETE', PUT_URL);
    enqueue('DELETE', ITEM2_URL, [putRespond(200, '{}')]);
    const { result } = await renderList();
    const getsBefore = getCount();
    // The list shows item-1, but the server no longer has it, so its DELETE answers 404.
    serverState = { ...serverState, items: serverState.items.filter((i) => i.id !== 'item-1') };

    const clear = settle(result.current.clearAll());
    await step(0);
    expect(deleteUrls()).toEqual([PUT_URL]);

    await act(async () => {
      releaseFirstDelete(putRespond(404, 'gone'));
      await clear;
    });

    expect(deleteUrls()).toEqual([PUT_URL, ITEM2_URL]);
    expect(getCount() - getsBefore).toBe(1);
    expect(hasItem('item-1')).toBe(false);
    expect(hasItem('item-2')).toBe(false);
    expect(dialogs.alert).toHaveBeenCalledTimes(0);
  });

  it('AC-6 failure: [A,B,C] with B failing sends no DELETE for C, one final refresh, server rows kept, one message and one log', async () => {
    const dialogs = spyDialogs();
    serverState = {
      ...serverState,
      items: [
        ...serverState.items,
        {
          ...serverState.items[1],
          id: 'item-3',
          product: { ...serverState.items[1].product, id: 'prod-3', name: 'Сыр' },
        },
      ],
    };
    enqueue('DELETE', PUT_URL, [putRespond(200, '{}')]);
    enqueue('DELETE', ITEM2_URL, [putRespond(500, 'boom')]);
    const { result } = await renderList();
    const getsBefore = getCount();

    await settle(result.current.clearAll());

    expect(deleteUrls()).toEqual([PUT_URL, ITEM2_URL]);
    expect(getCount() - getsBefore).toBe(1);
    expect(hasItem('item-1')).toBe(false);
    expect(hasItem('item-2')).toBe(true);
    expect(hasItem('item-3')).toBe(true);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось выполнить действие');
    expect(dialogs.error).toHaveBeenCalledTimes(1);
  });

  it('AC-6 single failure: a failed DELETE keeps the row visible while in flight and shows the server row after the reload', async () => {
    const dialogs = spyDialogs();
    const releaseDelete = holdNext('DELETE', PUT_URL);
    const { result } = await renderList();
    const releaseReload = holdNext('GET', LIST_URL);

    const removal = settle(result.current.removeItem('item-1'));
    await step(0);
    // A pending remove stays visible with its indicator; it is not hidden optimistically.
    expect.soft(hasItem('item-1')).toBe(true);

    releaseDelete(putRespond(500, 'boom'));
    await step(0);
    // The reload is in flight: the row is still there and no message is shown yet.
    expect(hasItem('item-1')).toBe(true);
    expect(dialogs.alert).toHaveBeenCalledTimes(0);

    releaseReload();
    await removal;
    expect(hasItem('item-1')).toBe(true);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось выполнить действие');
    expect(dialogs.error).toHaveBeenCalledTimes(1);
  });

  it('AC-3: the row stays locked until the reload settles; server values show; superseded failure is silent; then unlock', async () => {
    const dialogs = spyDialogs();
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putReject(), putReject()]);
    const { result } = await renderList();
    const releaseReload = holdNext('GET', LIST_URL);
    const done = startToggle(result);

    await step(0);
    await step(1000);
    await step(2000);
    await step(4000);
    await step(10_000);
    expect(putJournal()).toHaveLength(4);

    const releaseFollowup = holdNext('PUT', PUT_URL);
    // The next purchase starts while the mandatory reload remains held.
    const queued = settle(result.current.togglePurchased('item-1'));
    await settle(result.current.removeItem('item-1'));
    await settle(result.current.updateNote('item-1', 'x'));
    await settle(result.current.clearAll());
    expect(putJournal()).toHaveLength(5);
    expect(getCount()).toBe(2);
    expect(result.current.isItemBusy('item-1')).toBe(true);
    expect.soft(methodJournal('DELETE')).toHaveLength(0);
    releaseFollowup(putRespond(200, '{"isPurchased":false}'));
    await step(0);
    expect(result.current.isItemBusy('item-1')).toBe(true);

    setServerItem('item-1', { isPurchased: true, note: SERVER_NOTE });
    releaseReload();
    await Promise.all([done, queued]);
    await step(0);

    expect(currentItem().isPurchased).toBe(true);
    expect(currentItem().note).toBe(SERVER_NOTE);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(dialogs.error).not.toHaveBeenCalled();
    expect(getCount()).toBe(3);

    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(putJournal()).toHaveLength(5);
  });

  it('AC-7: production retry 1 with two failed reload GETs: no third GET, cache unchanged by the failure, unlock, one log and one message', async () => {
    const dialogs = spyDialogs();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 1, staleTime: 5 * 60 * 1000 } },
    });
    const releasePut = holdNext('PUT', PUT_URL);
    const { result } = await renderList();
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    const done = startToggle(result);
    await step(0);
    const before = { ...currentItem() };
    expect(before.isPurchased).toBe(true);

    await act(async () => {
      releasePut(putRespond(401, 'unauthorized'));
      await Promise.resolve();
    });
    await step(60_000);
    await step(120_000);
    await done;

    const after = { ...currentItem() };
    // The failed reload leaves the current display as it was: not the old snapshot.
    expect.soft(after).toEqual({ ...before, isPurchased: false });
    expect.soft(after.isPurchased).toBe(false);
    // Exactly the mount GET plus two failed reload GETs (retry 1); no third, no fallback 200.
    expect(getCount()).toBe(3);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось обновить список');

    enqueue('PUT', PUT_URL, [putRespond(200, '{"isPurchased":true}')]);
    await settle(result.current.togglePurchased('item-1'));
    expect(putJournal()).toHaveLength(2);
  });

  it('N2: an import invalidation must not cancel the held required reload of this list', async () => {
    const dialogs = spyDialogs();
    enqueue('PUT', PUT_URL, [putRespond(401, 'unauthorized')]);
    enqueue('POST', IMPORT_URL, [
      putRespond(
        200,
        JSON.stringify({ results: { added: [], created: [], skipped: [], failed: [] } })
      ),
    ]);
    const rendered = renderHook(
      () => ({ list: useShoppingListItems('list-1'), importer: useImportListText() }),
      { wrapper }
    );
    await step(0);
    const releaseReload = holdNext('GET', LIST_URL);
    const done = settle(rendered.result.current.list.togglePurchased('item-1'));
    await step(0);

    // Mount GET plus the held required reload.
    expect(getCount()).toBe(2);
    const getsBeforeImport = getCount();

    await act(async () => {
      await rendered.result.current.importer.mutateAsync({ listId: 'list-1', text: 'Молоко' });
    });
    await step(0);

    // The import refresh must not start another list read over the held required reload.
    expect(getCount()).toBe(getsBeforeImport);

    setServerItem('item-1', { note: SERVER_NOTE });
    releaseReload();
    await done;
    expect(currentItem().note).toBe(SERVER_NOTE);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось выполнить действие');
  });

  it('complete vs row: a row whose PUT is in flight blocks completeList (no history POST)', async () => {
    enqueue('POST', HISTORY_URL, [putRespond(200, '{}')]);
    const releasePut = holdNext('PUT', PUT_URL);
    const { result } = await renderList();

    const first = startToggle(result);
    await step(0);
    const complete = settle(result.current.completeList());
    await step(0);

    expect(methodJournal('POST')).toHaveLength(0);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([first, complete]);
    });
  });

  it('complete vs row: a held completeList blocks a toggle of any row (no PUT)', async () => {
    const releasePost = holdNext('POST', HISTORY_URL);
    const { result } = await renderList();

    const complete = settle(result.current.completeList());
    await step(0);
    expect(methodJournal('POST')).toHaveLength(1);

    const toggle = settle(result.current.togglePurchased('item-2'));
    await step(0);
    expect(putJournal()).toHaveLength(0);

    await act(async () => {
      releasePost(putRespond(200, '{}'));
      await Promise.all([complete, toggle]);
    });
  });

  it('F1 closure: a row delivered while completeList POST is in flight is busy and blocked until Complete fails and unlocks', async () => {
    const dialogs = spyDialogs();
    const releasePost = holdNext('POST', HISTORY_URL);
    const { result } = await renderList();

    const complete = settle(result.current.completeList());
    await step(0);
    expect(methodJournal('POST')).toHaveLength(1);

    const lateItem: Item = {
      id: 'item-3',
      isPurchased: false,
      note: null,
      product: {
        id: 'prod-3',
        name: 'Сыр',
        emoji: '🧀',
        isCustom: false,
        imageUrl: null,
        category: { name: 'Молочные продукты', emoji: '🧀', order: 1 },
      },
      variant: null,
    };
    act(() => {
      queryClient.setQueryData<ListData>(queryKeys.list('list-1'), (old) =>
        old ? { ...old, items: [...old.items, lateItem] } : old
      );
    });

    expect(result.current.isItemBusy('item-3')).toBe(true);
    expect(result.current.isListBusy).toBe(true);

    await settle(result.current.togglePurchased('item-3'));
    await settle(result.current.updateNote('item-3', 'срочно'));
    await settle(result.current.removeItem('item-3'));
    await settle(result.current.clearAll());
    await settle(result.current.completeList());

    expect(putJournal()).toHaveLength(0);
    expect(methodJournal('DELETE')).toHaveLength(0);
    expect(methodJournal('POST')).toHaveLength(1);

    await act(async () => {
      releasePost(putRespond(500, 'boom'));
      await complete;
    });
    await step(0);

    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(result.current.isItemBusy('item-3')).toBe(false);
    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(result.current.isListBusy).toBe(false);

    enqueue('PUT', '/api/lists/list-1/items/item-3', [putRespond(200, '{"isPurchased":true}')]);
    await settle(result.current.togglePurchased('item-3'));
    expect(putJournal()).toHaveLength(1);
  });

  it('F1 closure: a row delivered while completeList POST is in flight unlocks when Complete succeeds', async () => {
    const releasePost = holdNext('POST', HISTORY_URL);
    const { result } = await renderList();

    const complete = settle(result.current.completeList());
    await step(0);

    const lateItem: Item = {
      id: 'item-3',
      isPurchased: false,
      note: null,
      product: {
        id: 'prod-3',
        name: 'Сыр',
        emoji: '🧀',
        isCustom: false,
        imageUrl: null,
        category: { name: 'Молочные продукты', emoji: '🧀', order: 1 },
      },
      variant: null,
    };
    act(() => {
      queryClient.setQueryData<ListData>(queryKeys.list('list-1'), (old) =>
        old ? { ...old, items: [...old.items, lateItem] } : old
      );
    });

    expect(result.current.isItemBusy('item-3')).toBe(true);

    await act(async () => {
      releasePost(putRespond(200, '{}'));
      await complete;
    });
    await step(0);

    expect(result.current.isItemBusy('item-3')).toBe(false);
    expect(result.current.isListBusy).toBe(false);
    expect(router.push).toHaveBeenCalledWith('/history');
  });

  it('completeList keeps the empty-list guard and sends no POST when items is empty', async () => {
    serverState = { ...serverState, items: [] };
    const { result } = await renderList();

    await settle(result.current.completeList());

    expect(methodJournal('POST')).toHaveLength(0);
    expect(result.current.isListBusy).toBe(false);
  });

  it('ACK refresh: a read that started before the write is not joined; the row reads again after it settles', async () => {
    enqueue('PUT', PUT_URL, [putRespond(200, '{"isPurchased":true}')]);
    const { result } = await renderList();
    // An ordinary read starts before the write and is held (the mount read has settled).
    const releaseOldRead = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    const done = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(1);
    // The ACK refresh waits for the held read; it does not return that read's result.
    expect(getCount()).toBe(2);

    releaseOldRead();
    await step(10_000);
    await done;
    expect(putJournal()).toHaveLength(1);
    // The row's own fresh read starts after the held one settles.
    expect(getCount()).toBe(3);
  });
});

describe('F3/F4/F5 regressions (AGE-1649)', () => {
  const makeExtraItem = (id: string, name: string): Item => ({
    id,
    isPurchased: false,
    note: null,
    product: {
      id: `prod-${id}`,
      name,
      emoji: '🧀',
      isCustom: false,
      imageUrl: null,
      category: { name: 'Молочные продукты', emoji: '🧀', order: 1 },
    },
    variant: null,
  });

  const retryOneClient = () =>
    new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0, staleTime: 5 * 60 * 1000 } },
    });

  it('F3: remount during held PUT keeps item-1 busy, blocks conflicting writes, keeps item-2 usable and unlocks on 200', async () => {
    const releasePut = holdNext('PUT', PUT_URL);
    enqueue('PUT', ITEM2_URL, [putRespond(200, '{"isPurchased":false}')]);
    const firstMount = await renderList();

    const pending = startToggle(firstMount.result);
    await step(0);
    expect(putJournal()).toHaveLength(1);

    firstMount.unmount();
    const remounted = renderHook(() => useShoppingListItems('list-1'), { wrapper });

    expect(remounted.result.current.isItemBusy('item-1')).toBe(true);
    expect(remounted.result.current.isListBusy).toBe(true);
    expect(remounted.result.current.isItemBusy('item-2')).toBe(false);

    enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
    const queued = settle(remounted.result.current.togglePurchased('item-1'));
    await settle(remounted.result.current.removeItem('item-1'));
    await settle(remounted.result.current.updateNote('item-1', 'x'));
    await settle(remounted.result.current.clearAll());
    await settle(remounted.result.current.completeList());
    expect(putJournal()).toHaveLength(1);
    expect(methodJournal('DELETE')).toHaveLength(0);
    expect(methodJournal('POST')).toHaveLength(0);

    await settle(remounted.result.current.togglePurchased('item-2'));
    expect(
      journal.filter((entry) => entry.url === ITEM2_URL && entry.method === 'PUT')
    ).toHaveLength(1);

    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.all([pending, queued]);
    });
    await step(0);

    expect(remounted.result.current.isItemBusy('item-1')).toBe(false);
    expect(remounted.result.current.isListBusy).toBe(false);

    enqueue('PUT', PUT_URL, [putRespond(200, '{"isPurchased":false}')]);
    await settle(remounted.result.current.togglePurchased('item-1'));
    expect(putJournal()).toHaveLength(4);
  });

  it('F3: remount during held required GET keeps item-1 busy, blocks conflicting writes and unlocks on reload error', async () => {
    const dialogs = spyDialogs();
    enqueue('PUT', PUT_URL, [putRespond(401, 'unauthorized')]);
    const firstMount = await renderList();
    const releaseReload = holdNext('GET', LIST_URL);

    const pending = startToggle(firstMount.result);
    await step(0);
    expect(getCount()).toBe(2);

    firstMount.unmount();
    const remounted = renderHook(() => useShoppingListItems('list-1'), { wrapper });

    expect(remounted.result.current.isItemBusy('item-1')).toBe(true);
    expect(remounted.result.current.isListBusy).toBe(true);
    expect(remounted.result.current.isItemBusy('item-2')).toBe(false);

    const releaseFollowup = holdNext('PUT', PUT_URL);
    const queued = settle(remounted.result.current.togglePurchased('item-1'));
    await settle(remounted.result.current.removeItem('item-1'));
    await settle(remounted.result.current.updateNote('item-1', 'x'));
    await settle(remounted.result.current.clearAll());
    await settle(remounted.result.current.completeList());
    expect(putJournal()).toHaveLength(2);
    expect(getCount()).toBe(2);
    expect(methodJournal('DELETE')).toHaveLength(0);
    expect(methodJournal('POST')).toHaveLength(0);
    const releaseFresh = holdNext('GET', LIST_URL);
    releaseFollowup(putRespond(200, '{}'));
    await step(0);
    expect(remounted.result.current.isItemBusy('item-1')).toBe(true);

    releaseReload(putRespond(500, 'boom'));
    await step(0);
    expect(getCount()).toBe(3);
    expect(remounted.result.current.isItemBusy('item-1')).toBe(true);
    await act(async () => {
      releaseFresh();
      await Promise.all([pending, queued]);
    });
    await step(0);

    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(dialogs.error).not.toHaveBeenCalled();
    expect(getCount()).toBe(3);
    expect(remounted.result.current.isItemBusy('item-1')).toBe(false);
    expect(remounted.result.current.isListBusy).toBe(false);

    enqueue('PUT', PUT_URL, [putRespond(200, '{"isPurchased":true}')]);
    await settle(remounted.result.current.togglePurchased('item-1'));
    expect(putJournal()).toHaveLength(3);
  });

  it('F3: remount during held Complete keeps rows and list busy until Complete fails and succeeds', async () => {
    const dialogs = spyDialogs();
    const releaseFirstPost = holdNext('POST', HISTORY_URL);
    const firstMount = await renderList();

    const firstComplete = settle(firstMount.result.current.completeList());
    await step(0);
    expect(methodJournal('POST')).toHaveLength(1);

    firstMount.unmount();
    const remounted = renderHook(() => useShoppingListItems('list-1'), { wrapper });

    expect(remounted.result.current.isListBusy).toBe(true);
    expect(remounted.result.current.isItemBusy('item-1')).toBe(true);
    expect(remounted.result.current.isItemBusy('item-2')).toBe(true);

    await settle(remounted.result.current.completeList());
    await settle(remounted.result.current.togglePurchased('item-1'));
    await settle(remounted.result.current.removeItem('item-2'));
    await settle(remounted.result.current.updateNote('item-1', 'x'));
    await settle(remounted.result.current.clearAll());
    expect(methodJournal('POST')).toHaveLength(1);
    expect(putJournal()).toHaveLength(0);
    expect(methodJournal('DELETE')).toHaveLength(0);

    await act(async () => {
      releaseFirstPost(putRespond(500, 'boom'));
      await firstComplete;
    });
    await step(0);

    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось завершить список');
    expect(remounted.result.current.isListBusy).toBe(false);
    expect(remounted.result.current.isItemBusy('item-1')).toBe(false);

    const releaseSecondPost = holdNext('POST', HISTORY_URL);
    const secondComplete = settle(remounted.result.current.completeList());
    await step(0);
    expect(methodJournal('POST')).toHaveLength(2);

    remounted.unmount();
    const thirdMount = renderHook(() => useShoppingListItems('list-1'), { wrapper });
    expect(thirdMount.result.current.isListBusy).toBe(true);
    expect(thirdMount.result.current.isItemBusy('item-1')).toBe(true);

    await act(async () => {
      releaseSecondPost(putRespond(200, '{}'));
      await secondComplete;
    });
    await step(0);

    expect(thirdMount.result.current.isListBusy).toBe(false);
    expect(thirdMount.result.current.isItemBusy('item-1')).toBe(false);
  });

  it('F3 isolation: lock on list-1 does not block list-2 in same QueryClient or list-1 in another QueryClient', async () => {
    const releaseList1Put = holdNext('PUT', PUT_URL);
    enqueue('GET', '/api/lists/list-2', [
      putRespond(200, JSON.stringify({ ...makeListData(), id: 'list-2' })),
    ]);
    enqueue('PUT', '/api/lists/list-2/items/item-1', [putRespond(200, '{"isPurchased":true}')]);

    const list1 = await renderList();
    const pendingList1 = startToggle(list1.result);
    await step(0);

    const list2 = renderHook(() => useShoppingListItems('list-2'), { wrapper });
    await step(0);
    expect(list2.result.current.isListBusy).toBe(false);
    expect(list2.result.current.isItemBusy('item-1')).toBe(false);

    await settle(list2.result.current.togglePurchased('item-1'));
    expect(
      journal.filter(
        (entry) => entry.url === '/api/lists/list-2/items/item-1' && entry.method === 'PUT'
      )
    ).toHaveLength(1);

    const otherClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } },
    });
    const otherWrapper = ({ children }: { children: ReactNode }) => (
      <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
        <QueryClientProvider client={otherClient}>{children}</QueryClientProvider>
      </NextIntlClientProvider>
    );
    enqueue('PUT', PUT_URL, [putRespond(200, '{"isPurchased":true}')]);
    const otherList1 = renderHook(() => useShoppingListItems('list-1'), { wrapper: otherWrapper });
    await step(0);
    expect(otherList1.result.current.isListBusy).toBe(false);
    expect(otherList1.result.current.isItemBusy('item-1')).toBe(false);

    await settle(otherList1.result.current.togglePurchased('item-1'));
    expect(journal.filter((entry) => entry.url === PUT_URL && entry.method === 'PUT')).toHaveLength(
      2
    );
    otherClient.clear();

    await act(async () => {
      releaseList1Put(putRespond(200, '{"isPurchased":true}'));
      await pendingList1;
    });
  });

  it('F4: refreshAfterWrite waits for a paused list retryer without cancelling it, then runs a fresh read', async () => {
    queryClient = retryOneClient();
    const { result } = await renderList();
    const releasePut = holdNext('PUT', PUT_URL);
    const toggleDone = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(1);

    const releaseOldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    act(() => onlineManager.setOnline(false));
    await act(async () => {
      releaseOldGet(putRespond(500, 'temp error'));
      await Promise.resolve();
    });
    await step(0);

    const query = queryClient.getQueryCache().find({ queryKey: queryKeys.list('list-1') });
    expect(query?.state.fetchStatus).toBe('paused');

    const staleSnapshot = JSON.stringify(serverState);
    const releaseResumedRetry = holdNext('GET', LIST_URL);
    await act(async () => {
      releasePut(putRespond(200, '{"isPurchased":true}'));
      await Promise.resolve();
    });
    await step(1);

    // Paused old cycle was not cancelled; refreshAfterWrite waits for it before unlocking.
    expect(getCount()).toBe(2);
    expect(result.current.isItemBusy('item-1')).toBe(true);

    await act(async () => {
      onlineManager.setOnline(true);
      await Promise.resolve();
    });
    await step(0);
    expect(getCount()).toBe(3);

    setServerItem('item-1', { note: SERVER_NOTE });
    releaseResumedRetry(putRespond(200, staleSnapshot));
    await step(1);
    await toggleDone;
    await step(1);

    // 1 mount + 1 failed initial + 1 stale resumed retry + 1 fresh follow-up read.
    expect(getCount()).toBe(4);
    expect(currentItem('item-1').note).toBe(SERVER_NOTE);
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });

  it.each([200, 404] as const)(
    'F5: single removeItem (%s) keeps item removed when follow-up reload fails with retry 1',
    async (status) => {
      const dialogs = spyDialogs();
      queryClient = retryOneClient();
      const { result } = await renderList();
      enqueue('DELETE', PUT_URL, [putRespond(status, status === 404 ? 'gone' : '{}')]);
      enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);

      const done = settle(result.current.removeItem('item-1'));
      await step(0);
      await step(0);
      await done;
      await step(1);

      expect(hasItem('item-1')).toBe(false);
      expect(hasItem('item-2')).toBe(true);
      expect(getCount()).toBe(3);
      expect(rollbackCount()).toBe(0);
      expect(dialogs.alert).not.toHaveBeenCalled();
      expect(result.current.isItemBusy('item-1')).toBe(false);
    }
  );

  it('F5: single updateNote (200) keeps saved note when follow-up reload fails with retry 1', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();
    enqueue('PUT', PUT_URL, [putRespond(200, '{"note":"срочно"}')]);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);

    const done = settle(result.current.updateNote('item-1', 'срочно'));
    await step(0);
    await step(0);
    await done;
    await step(1);

    expect(currentItem('item-1').note).toBe('срочно');
    expect(getCount()).toBe(3);
    expect(rollbackCount()).toBe(0);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });

  it('F5: partial clearAll [A,B,C] (A 200, B 500) keeps A removed and B,C visible when reload fails with retry 1', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    serverState = {
      ...serverState,
      items: [...serverState.items, makeExtraItem('item-3', 'Сыр')],
    };
    const { result } = await renderList();
    enqueue('DELETE', PUT_URL, [putRespond(200, '{}')]);
    enqueue('DELETE', ITEM2_URL, [putRespond(500, 'boom')]);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);

    const done = settle(result.current.clearAll());
    await step(0);
    await step(0);
    await done;
    await step(1);

    expect(deleteUrls()).toEqual([PUT_URL, ITEM2_URL]);
    expect(getCount()).toBe(3);
    expect(hasItem('item-1')).toBe(false);
    expect(hasItem('item-2')).toBe(true);
    expect(hasItem('item-3')).toBe(true);
    expect(rollbackCount()).toBe(0);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось обновить список');
    expect(result.current.isListBusy).toBe(false);
  });

  it('F5: failed single DELETE keeps row visible when terminal reload also fails with retry 1', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();
    enqueue('DELETE', PUT_URL, [putRespond(500, 'boom')]);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);

    const done = settle(result.current.removeItem('item-1'));
    await step(0);
    await step(0);
    await done;
    await step(1);

    expect(hasItem('item-1')).toBe(true);
    expect(getCount()).toBe(3);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось обновить список');
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });

  it('F5: a held pre-ACK GET settling with stale data does not erase ACK when the fresh reload fails (remove, note, partial batch)', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    // 1) removeItem with held pre-ACK GET
    const releaseOldGet1 = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    enqueue('DELETE', PUT_URL, [putRespond(200, '{}')]);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    const removeDone = settle(result.current.removeItem('item-1'));
    await step(0);

    // Pre-ACK GET still returns item-1; fresh GET fails twice.
    releaseOldGet1(putRespond(200, JSON.stringify(makeListData())));
    await step(0);
    await removeDone;

    expect(hasItem('item-1')).toBe(false);
    expect(hasItem('item-2')).toBe(true);
    expect(getCount()).toBe(4);

    // 2) updateNote on item-2 with held pre-ACK GET
    const releaseOldGet2 = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(5);

    enqueue('PUT', ITEM2_URL, [putRespond(200, '{"note":"без корочки"}')]);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    const noteDone = settle(result.current.updateNote('item-2', 'без корочки'));
    await step(0);

    releaseOldGet2(
      putRespond(
        200,
        JSON.stringify({ id: 'list-1', name: 'Список', items: [makeListData().items[1]] })
      )
    );
    await step(0);
    await noteDone;

    expect(currentItem('item-2').note).toBe('без корочки');
    expect(getCount()).toBe(7);

    // 3) partial clearAll [item-2, item-3] with held pre-ACK GET
    const item3 = makeExtraItem('item-3', 'Сыр');
    act(() => {
      queryClient.setQueryData<ListData>(queryKeys.list('list-1'), (old) =>
        old ? { ...old, items: [...old.items, item3] } : old
      );
    });
    const staleBeforeBatch = {
      id: 'list-1',
      name: 'Список',
      items: [makeListData().items[1], item3],
    };
    const releaseOldGet3 = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(8);

    enqueue('DELETE', ITEM2_URL, [putRespond(200, '{}')]);
    enqueue('DELETE', '/api/lists/list-1/items/item-3', [putRespond(500, 'boom')]);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    const clearDone = settle(result.current.clearAll());
    await step(0);

    releaseOldGet3(putRespond(200, JSON.stringify(staleBeforeBatch)));
    await step(0);
    await clearDone;

    expect(hasItem('item-2')).toBe(false);
    expect(hasItem('item-3')).toBe(true);
    expect(getCount()).toBe(10);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось обновить список');
  });
});

describe('F5/F6 exact CODE r3 orders and ACK-before/after-GET coverage (AGE-1649)', () => {
  const makeExtraItem = (id: string, name: string): Item => ({
    id,
    isPurchased: false,
    note: null,
    product: {
      id: `prod-${id}`,
      name,
      emoji: '🧀',
      isCustom: false,
      imageUrl: null,
      category: { name: 'Молочные продукты', emoji: '🧀', order: 1 },
    },
    variant: null,
  });

  const retryOneClient = () =>
    new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0, staleTime: 5 * 60 * 1000 } },
    });

  it('F5 exact CODE r3: DELETE A 200 -> old GET [A,B,C] settles -> DELETE B 500 -> two failed final GETs keep [B,C], no DELETE C, unlock, one log and reloadFailed', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    serverState = {
      ...serverState,
      items: [...serverState.items, makeExtraItem('item-3', 'Сыр')],
    };
    const oldSnapshot = JSON.stringify(serverState);
    const { result } = await renderList();

    const releaseOldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    enqueue('DELETE', PUT_URL, [putRespond(200, '{}')]);
    const releaseDeleteB = holdNext('DELETE', ITEM2_URL);
    const clearDone = settle(result.current.clearAll());
    await step(0);

    expect(deleteUrls()).toEqual([PUT_URL, ITEM2_URL]);
    expect(hasItem('item-1')).toBe(false);

    releaseOldGet(putRespond(200, oldSnapshot));
    await step(0);
    expect(
      queryClient.getQueryCache().find({ queryKey: queryKeys.list('list-1') })?.state.fetchStatus
    ).toBe('idle');

    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    releaseDeleteB(putRespond(500, 'boom'));
    await step(0);
    await step(0);
    await clearDone;
    await step(1);

    expect(deleteUrls()).toEqual([PUT_URL, ITEM2_URL]);
    expect(getCount()).toBe(4);
    expect(hasItem('item-1')).toBe(false);
    expect(hasItem('item-2')).toBe(true);
    expect(hasItem('item-3')).toBe(true);
    expect(rollbackCount()).toBe(0);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось обновить список');
    expect(result.current.isListBusy).toBe(false);
    expect(result.current.isItemBusy('item-2')).toBe(false);
  });

  it('F5 exact CODE r3: DELETE A 200 -> old GET [A,B,C] settles -> DELETE B 500 -> successful final GET remains source of data', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    serverState = {
      ...serverState,
      items: [...serverState.items, makeExtraItem('item-3', 'Сыр')],
    };
    const oldSnapshot = JSON.stringify(serverState);
    const { result } = await renderList();

    const releaseOldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    enqueue('DELETE', PUT_URL, [putRespond(200, '{}')]);
    const releaseDeleteB = holdNext('DELETE', ITEM2_URL);
    const clearDone = settle(result.current.clearAll());
    await step(0);

    releaseOldGet(putRespond(200, oldSnapshot));
    await step(0);

    setServerItem('item-3', { note: SERVER_NOTE });
    releaseDeleteB(putRespond(500, 'boom'));
    await step(0);
    await clearDone;
    await step(1);

    expect(deleteUrls()).toEqual([PUT_URL, ITEM2_URL]);
    expect(getCount()).toBe(3);
    expect(hasItem('item-1')).toBe(false);
    expect(hasItem('item-2')).toBe(true);
    expect(currentItem('item-3').note).toBe(SERVER_NOTE);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось выполнить действие');
    expect(result.current.isListBusy).toBe(false);
  });

  it('F6 exact CODE r3: old GET returns false before PUT 204, then two failed fresh GETs keep true in cache and unlock', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    const releaseOldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    const releasePut = holdNext('PUT', PUT_URL);
    const toggleDone = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(1);
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(result.current.isItemBusy('item-1')).toBe(true);

    // Old GET resolves with isPurchased=false before PUT 204 returns, leaving the query idle.
    releaseOldGet(putRespond(200, JSON.stringify(makeListData())));
    await step(0);
    expect(
      queryClient.getQueryCache().find({ queryKey: queryKeys.list('list-1') })?.state.fetchStatus
    ).toBe('idle');

    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    releasePut(putRespond(204, null));
    await step(0);
    await step(0);
    await toggleDone;
    await step(1);

    expect(putJournal()).toHaveLength(1);
    expect(putJournal()[0]?.body).toEqual({ isPurchased: true });
    expect(getCount()).toBe(4);
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(rollbackCount()).toBe(0);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(dialogs.error).not.toHaveBeenCalled();
    expect(result.current.isItemBusy('item-1')).toBe(false);

    enqueue('PUT', PUT_URL, [putRespond(204, null)]);
    await settle(result.current.togglePurchased('item-1'));
    expect(putJournal()).toHaveLength(2);
  });

  it('F6 controlled order: PUT 204 settles before held old GET returns false, then two failed fresh GETs keep true and unlock', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    const releaseOldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    const releasePut = holdNext('PUT', PUT_URL);
    const toggleDone = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(1);

    releasePut(putRespond(204, null));
    await step(0);
    expect(getCount()).toBe(2);
    expect(result.current.isItemBusy('item-1')).toBe(true);

    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    releaseOldGet(putRespond(200, JSON.stringify(makeListData())));
    await step(0);
    await step(0);
    await toggleDone;
    await step(1);

    expect(putJournal()).toHaveLength(1);
    expect(getCount()).toBe(4);
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(rollbackCount()).toBe(0);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });

  it('F6 successful fresh GET: old GET returns false before PUT 204, then successful fresh GET applies server response', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    const releaseOldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    const releasePut = holdNext('PUT', PUT_URL);
    const toggleDone = startToggle(result);
    await step(0);

    releaseOldGet(putRespond(200, JSON.stringify(makeListData())));
    await step(0);

    const freshServerList: ListData = {
      ...makeListData(),
      items: [
        { ...makeListData().items[0], isPurchased: false, note: SERVER_NOTE },
        makeListData().items[1],
      ],
    };
    enqueue('GET', LIST_URL, [putRespond(200, JSON.stringify(freshServerList))]);
    releasePut(putRespond(204, null));
    await step(0);
    await toggleDone;
    await step(1);

    expect(putJournal()).toHaveLength(1);
    expect(getCount()).toBe(3);
    expect(currentItem('item-1').isPurchased).toBe(false);
    expect(currentItem('item-1').note).toBe(SERVER_NOTE);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });
});

describe('F7 malformed list GET shape and empty items regressions (AGE-1649)', () => {
  const retryOneClient = () =>
    new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0, staleTime: 5 * 60 * 1000 } },
    });

  it.each([
    ['items: null', JSON.stringify({ id: 'list-1', name: 'Список', items: null })],
    ['missing items', JSON.stringify({ id: 'list-1', name: 'Список' })],
    ['items object', JSON.stringify({ id: 'list-1', name: 'Список', items: {} })],
    ['items string', JSON.stringify({ id: 'list-1', name: 'Список', items: 'invalid' })],
    ['top-level null', JSON.stringify(null)],
    ['top-level array', JSON.stringify([])],
  ])(
    'F7: rejects %s before cache write, triggers retry:1, preserves cache on 500 and applies valid retry',
    async (_label, malformedBody) => {
      queryClient = retryOneClient();
      const { result } = await renderList();

      // 1) Malformed attempt 1 followed by 500 retry keeps existing valid cache.
      enqueue('GET', LIST_URL, [
        putRespond(200, malformedBody),
        putRespond(500, JSON.stringify({ error: 'boom' })),
      ]);
      const refreshFailed = settle(
        queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') })
      );
      await step(0);
      await step(0);
      await refreshFailed;
      await step(1);

      expect(getCount()).toBe(3);
      expect(Array.isArray(result.current.items)).toBe(true);
      expect(currentItem('item-1').product.name).toBe('Молоко');
      expect(hasItem('item-2')).toBe(true);

      // 2) Malformed attempt 1 followed by valid retry applies the fresh server response.
      setServerItem('item-1', { note: SERVER_NOTE });
      enqueue('GET', LIST_URL, [putRespond(200, malformedBody)]);
      const refreshRecovered = settle(
        queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') })
      );
      await step(0);
      await step(0);
      await refreshRecovered;
      await step(1);

      expect(getCount()).toBe(5);
      expect(currentItem('item-1').note).toBe(SERVER_NOTE);
    }
  );

  it('F7: accepts valid items:[] as server response and protects it from malformed GET + 500', async () => {
    queryClient = retryOneClient();
    const { result } = await renderList();

    enqueue('GET', LIST_URL, [
      putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список', items: [] })),
    ]);
    const refreshEmpty = settle(
      queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') })
    );
    await step(0);
    await refreshEmpty;
    await step(1);

    expect(getCount()).toBe(2);
    expect(result.current.items).toEqual([]);
    expect(queryClient.getQueryData<ListData>(queryKeys.list('list-1'))?.items).toEqual([]);

    enqueue('GET', LIST_URL, [
      putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список', items: null })),
      putRespond(500, JSON.stringify({ error: 'boom' })),
    ]);
    const refreshMalformed = settle(
      queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') })
    );
    await step(0);
    await step(0);
    await refreshMalformed;
    await step(1);

    expect(getCount()).toBe(4);
    expect(result.current.items).toEqual([]);
    expect(queryClient.getQueryData<ListData>(queryKeys.list('list-1'))?.items).toEqual([]);
  });

  it('F7: old GET 200 {items:null} before PUT 204 retries before ACK, preserves A=true through two 500 final GETs, and unlocks without TypeError or alert', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    const releaseOldGet1 = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(getCount()).toBe(2);

    const releasePut = holdNext('PUT', PUT_URL);
    const toggleDone = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(1);
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(result.current.isItemBusy('item-1')).toBe(true);

    // Old GET attempt 1 returns malformed 200 {items:null}; rejected before cache and retried before ACK.
    const releaseOldGetRetry = holdNext('GET', LIST_URL);
    releaseOldGet1(putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список', items: null })));
    await step(0);

    expect(getCount()).toBe(3);
    expect(Array.isArray(queryClient.getQueryData<ListData>(queryKeys.list('list-1'))?.items)).toBe(
      true
    );
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(result.current.isItemBusy('item-1')).toBe(true);

    // Finish the old GET cycle with 500 before PUT 204 arrives.
    releaseOldGetRetry(putRespond(500, JSON.stringify({ error: 'boom' })));
    await step(0);
    expect(
      queryClient.getQueryCache().find({ queryKey: queryKeys.list('list-1') })?.state.fetchStatus
    ).toBe('idle');
    expect(currentItem('item-1').isPurchased).toBe(true);

    enqueue('GET', LIST_URL, [
      putRespond(500, JSON.stringify({ error: 'boom' })),
      putRespond(500, JSON.stringify({ error: 'boom' })),
    ]);
    releasePut(putRespond(204, null));
    await step(0);
    await step(0);
    await toggleDone;
    await step(1);

    expect(putJournal()).toHaveLength(1);
    expect(putJournal()[0]?.body).toEqual({ isPurchased: true });
    expect(getCount()).toBe(5);
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(rollbackCount()).toBe(0);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(dialogs.error).not.toHaveBeenCalled();
    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(journal.map(({ method, url }) => [method, url])).toEqual([
      ['GET', LIST_URL],
      ['GET', LIST_URL],
      ['PUT', PUT_URL],
      ['GET', LIST_URL],
      ['GET', LIST_URL],
      ['GET', LIST_URL],
    ]);
  });

  it('F7: old GET 200 {items:null} whose retry returns valid stale false before PUT 204 still preserves A=true through two 500 final GETs', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    const releaseOldGet1 = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);

    const releasePut = holdNext('PUT', PUT_URL);
    const toggleDone = startToggle(result);
    await step(0);

    const releaseOldGetRetry = holdNext('GET', LIST_URL);
    releaseOldGet1(putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список', items: null })));
    await step(0);
    expect(getCount()).toBe(3);

    releaseOldGetRetry(putRespond(200, JSON.stringify(makeListData())));
    await step(0);
    expect(
      queryClient.getQueryCache().find({ queryKey: queryKeys.list('list-1') })?.state.fetchStatus
    ).toBe('idle');

    enqueue('GET', LIST_URL, [
      putRespond(500, JSON.stringify({ error: 'boom' })),
      putRespond(500, JSON.stringify({ error: 'boom' })),
    ]);
    releasePut(putRespond(204, null));
    await step(0);
    await step(0);
    await toggleDone;
    await step(1);

    expect(putJournal()).toHaveLength(1);
    expect(getCount()).toBe(5);
    expect(currentItem('item-1').isPurchased).toBe(true);
    expect(dialogs.alert).not.toHaveBeenCalled();
    expect(dialogs.error).not.toHaveBeenCalled();
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });

  it('F7: required reload after failed write rejects malformed 200 with retry:1 and accepts valid items:[] on retry', async () => {
    const dialogs = spyDialogs();
    queryClient = retryOneClient();
    const { result } = await renderList();

    // 1) Failed PUT 401 -> required GET returns malformed 200 then 500 -> preserves cache and alerts reloadFailed.
    enqueue('PUT', PUT_URL, [putRespond(401, JSON.stringify({ error: 'unauthorized' }))]);
    enqueue('GET', LIST_URL, [
      putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список', items: null })),
      putRespond(500, JSON.stringify({ error: 'boom' })),
    ]);

    const firstDone = settle(result.current.togglePurchased('item-1'));
    await step(0);
    await step(0);
    await firstDone;
    await step(1);

    expect(getCount()).toBe(3);
    expect(hasItem('item-1')).toBe(true);
    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenLastCalledWith('Не удалось обновить список');

    // 2) Failed PUT 401 -> required GET returns malformed 200 then valid items:[] -> applies [] and alerts rowFailed.
    enqueue('PUT', PUT_URL, [putRespond(401, JSON.stringify({ error: 'unauthorized' }))]);
    enqueue('GET', LIST_URL, [
      putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список' })),
      putRespond(200, JSON.stringify({ id: 'list-1', name: 'Список', items: [] })),
    ]);

    const secondDone = settle(result.current.togglePurchased('item-1'));
    await step(0);
    await step(0);
    await secondDone;
    await step(1);

    expect(getCount()).toBe(5);
    expect(result.current.items).toEqual([]);
    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(dialogs.error).toHaveBeenCalledTimes(2);
    expect(dialogs.alert).toHaveBeenLastCalledWith('Не удалось выполнить действие');
  });
});

describe('F8 required GET retry lifecycle across unmount and remount (AGE-1649)', () => {
  const productionRetryClient = () =>
    new QueryClient({
      defaultOptions: {
        queries: {
          staleTime: 5 * 60 * 1000,
          gcTime: 10 * 60 * 1000,
          refetchOnWindowFocus: false,
          retry: 1,
        },
      },
    });

  it('F8 hook: unmounting during held first required GET preserves retry:1 across remount and offline pause without extra GETs', async () => {
    const dialogs = spyDialogs();
    queryClient = productionRetryClient();
    let latestHook!: ReturnType<typeof useShoppingListItems>;
    function Harness() {
      latestHook = useShoppingListItems('list-1');
      return null;
    }
    const view = render(
      <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>
      </NextIntlClientProvider>
    );
    await step(0);

    enqueue('PUT', PUT_URL, [putRespond(401, 'unauthorized')]);
    const releaseRequired1 = holdNext('GET', LIST_URL);
    const releaseRequired2 = holdNext('GET', LIST_URL);
    const done = latestHook.togglePurchased('item-1').catch((error: unknown) => error);
    await step(0);
    expect(getCount()).toBe(2);

    // Unmount only the list view while the root QueryClientProvider survives navigation.
    view.rerender(
      <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
        <QueryClientProvider client={queryClient}>{null}</QueryClientProvider>
      </NextIntlClientProvider>
    );

    // First 500 arrives while no component is mounted; offline pauses retry until back online.
    onlineManager.setOnline(false);
    releaseRequired1(putRespond(500, 'boom'));
    await step(0);
    await step(2000);
    expect(getCount()).toBe(2);

    onlineManager.setOnline(true);
    await step(0);
    expect(getCount()).toBe(3);

    view.rerender(
      <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>
      </NextIntlClientProvider>
    );
    await step(0);
    expect(getCount()).toBe(3);
    expect(latestHook.isItemBusy('item-1')).toBe(true);

    setServerItem('item-1', { isPurchased: false, note: SERVER_NOTE });
    releaseRequired2();
    await step(0);
    await done;
    await step(1);

    expect(putJournal()).toHaveLength(1);
    expect(getCount()).toBe(3);
    expect(currentItem('item-1').isPurchased).toBe(false);
    expect(currentItem('item-1').note).toBe(SERVER_NOTE);
    expect(latestHook.isItemBusy('item-1')).toBe(false);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось выполнить действие');
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: queryKeys.list('list-1') })
        ?.getObserversCount()
    ).toBe(1);
  });

  it('F8 hook: after 500 -> 500 without observers, scoped observer is cleaned up without leaking onto the query', async () => {
    const dialogs = spyDialogs();
    queryClient = productionRetryClient();
    const firstMount = await renderList();

    enqueue('PUT', PUT_URL, [putRespond(401, 'unauthorized')]);
    const releaseRequired1 = holdNext('GET', LIST_URL);
    enqueue('GET', LIST_URL, [putRespond(500, 'boom'), putRespond(500, 'boom')]);
    const done = startToggle(firstMount.result);
    await step(0);
    expect(getCount()).toBe(2);

    firstMount.unmount();
    releaseRequired1(putRespond(500, 'boom'));
    await step(0);
    await step(1000);
    await done;

    expect(getCount()).toBe(3);
    expect(currentItem('item-1').isPurchased).toBe(false);
    expect(dialogs.error).toHaveBeenCalledTimes(1);
    expect(dialogs.alert).toHaveBeenCalledWith('Не удалось обновить список');
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: queryKeys.list('list-1') })
        ?.getObserversCount()
    ).toBe(0);
  });
});

describe('background purchase lease', () => {
  it('retains one reconnect while a conflicting note holds the row, and waits for online', async () => {
    spyDialogs();
    enqueue(
      'PUT',
      PUT_URL,
      Array.from({ length: 4 }, () => putRespond(500, 'retry'))
    );
    const { result } = await renderList();
    const initial = startToggle(result);
    await step(0);
    await step(1000);
    await step(2000);
    await step(4000);
    await initial;
    const release = holdNext('PUT', PUT_URL);
    const note = settle(result.current.updateNote('item-1', 'held'));
    await step(0);
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      onlineManager.setOnline(false);
    });
    release(putRespond(200, '{}'));
    await step(0);
    await note;
    await step(0);
    expect(putJournal()).toHaveLength(5);
    enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
    act(() => onlineManager.setOnline(true));
    await step(0);
    expect(putJournal()).toHaveLength(6);
    await step(10000);
    expect(putJournal()).toHaveLength(6);
  });

  it('excludes other row writes and queues a toggle until the rearmed PUT settles', async () => {
    spyDialogs();
    enqueue(
      'PUT',
      PUT_URL,
      Array.from({ length: 4 }, () => putRespond(500, 'retry'))
    );
    const { result } = await renderList();
    const initial = startToggle(result);
    await step(0);
    await step(1000);
    await step(2000);
    await step(4000);
    await initial;
    const release = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await step(0);
    expect(putJournal()).toHaveLength(5);
    const removal = settle(result.current.removeItem('item-1'));
    const next = startToggle(result);
    await step(0);
    expect(methodJournal('DELETE')).toHaveLength(0);
    expect(putJournal()).toHaveLength(5);
    expect(currentItem().isPurchased).toBe(false);
    release(putRespond(200, '{}'));
    await step(0);
    await Promise.all([removal, next]);
    expect(putJournal()).toHaveLength(6);
    expect(putJournal()[5].body).toEqual({ isPurchased: false });
    await step(10000);
    expect(putJournal()).toHaveLength(6);
  });
});

describe('FIFO behavioral checkpoints', () => {
  const bodies = (url = PUT_URL) =>
    putJournal()
      .filter((entry) => entry.url === url)
      .map((entry) => entry.body);
  const toggle = (
    result: { current: { togglePurchased: (id: string) => Promise<void> } },
    id = 'item-1'
  ) => {
    void result.current.togglePurchased(id).catch(() => {});
  };

  it('holds ABA first attempts per item while another item progresses', async () => {
    const release = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(200, '{}'), putRespond(200, '{}')]);
    const releaseNeighbor = holdNext('PUT', ITEM2_URL);
    const originalFetch = globalThis.fetch;
    let active = 0;
    let itemActive = 0;
    let maxItemActive = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const tracked = init?.method === 'PUT' && [PUT_URL, ITEM2_URL].includes(String(input));
      const item = tracked && String(input) === PUT_URL;
      if (tracked) active++;
      if (item) maxItemActive = Math.max(maxItemActive, ++itemActive);
      try {
        return await originalFetch(input, init);
      } finally {
        if (tracked) active--;
        if (item) itemActive--;
      }
    });
    const { result } = await renderList();
    toggle(result);
    await step(0);
    toggle(result);
    await step(0);
    toggle(result);
    toggle(result, 'item-2');
    await step(0);
    expect(bodies(ITEM2_URL)).toEqual([{ isPurchased: false }]);
    expect(bodies()).toEqual([{ isPurchased: true }]);
    expect(maxItemActive).toBe(1);
    expect(active).toBe(2);
    releaseNeighbor(putRespond(200, '{}'));
    release(putRespond(200, '{}'));
    await step(0);
    expect(bodies()).toEqual([
      { isPurchased: true },
      { isPurchased: false },
      { isPurchased: true },
    ]);
  });

  it('retains the middle ABA attempt after the first settles', async () => {
    const first = holdNext('PUT', PUT_URL);
    const second = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
    const { result } = await renderList();
    toggle(result);
    await step(0);
    toggle(result);
    await step(0);
    toggle(result);
    await step(0);
    first(putRespond(200, '{}'));
    await step(0);
    expect(bodies()).toEqual([{ isPurchased: true }, { isPurchased: false }]);
    second(putRespond(200, '{}'));
    await step(0);
    expect(bodies()).toEqual([
      { isPurchased: true },
      { isPurchased: false },
      { isPurchased: true },
    ]);
  });

  it('does not retry a superseded revision after its backoff', async () => {
    enqueue('PUT', PUT_URL, [putRespond(500, '{}'), putRespond(200, '{}'), putRespond(200, '{}')]);
    const { result } = await renderList();
    toggle(result);
    await step(0);
    const second = startToggle(result);
    await step(0);
    await second;
    expect(bodies()).toEqual([{ isPurchased: true }, { isPurchased: false }]);
    expect(currentItem().isPurchased).toBe(false);
    await step(10000);
    expect(bodies()).toEqual([{ isPurchased: true }, { isPurchased: false }]);
  });
});

describe('started retry ownership', () => {
  it('uses a superseded retry ACK as baseline when the next intent fails permanently', async () => {
    spyDialogs();
    enqueue('PUT', PUT_URL, [putRespond(500, 'retry')]);
    const release = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(401, 'denied')]);
    const originalFetch = globalThis.fetch;
    let active = 0;
    let maxActive = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const tracked = String(input) === PUT_URL && init?.method === 'PUT';
      if (tracked) maxActive = Math.max(maxActive, ++active);
      try {
        return await originalFetch(input, init);
      } finally {
        if (tracked) active--;
      }
    });
    const { result } = await renderList();
    const first = startToggle(result);
    await step(1000);
    expect(putJournal()).toHaveLength(2);
    const second = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(2);
    expect(currentItem().isPurchased).toBe(false);
    expect(maxActive).toBe(1);
    release(putRespond(200, '{}'));
    await step(0);
    await Promise.all([first, second]);
    expect(putJournal().map((entry) => entry.body)).toEqual([
      { isPurchased: true },
      { isPurchased: true },
      { isPurchased: false },
    ]);
    expect(currentItem().isPurchased).toBe(true);
    await step(10000);
    expect(putJournal()).toHaveLength(3);
    expect(maxActive).toBe(1);
  });

  it.each([2, 3, 4])(
    'lets started attempt #%i settle before the next FIFO intent',
    async (attempt) => {
      spyDialogs();
      enqueue(
        'PUT',
        PUT_URL,
        Array.from({ length: attempt - 1 }, () => putRespond(500, 'retry'))
      );
      const release = holdNext('PUT', PUT_URL);
      enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
      const { result } = await renderList();
      const first = startToggle(result);
      await step(0);
      for (const delay of [1000, 2000, 4000].slice(0, attempt - 1)) await step(delay);
      expect(putJournal()).toHaveLength(attempt);
      const second = startToggle(result);
      await step(0);
      expect(putJournal()).toHaveLength(attempt);
      expect(currentItem().isPurchased).toBe(false);
      release(putRespond(500, 'retry'));
      await step(0);
      await Promise.all([first, second]);
      expect(putJournal().map((entry) => entry.body)).toEqual([
        ...Array.from({ length: attempt }, () => ({ isPurchased: true })),
        { isPurchased: false },
      ]);
      await step(10000);
      expect(putJournal()).toHaveLength(attempt + 1);
      expect(currentItem().isPurchased).toBe(false);
    }
  );
});

describe('started rearm ownership', () => {
  it('settles an old rearm before starting the next intent and suppresses further retries', async () => {
    spyDialogs();
    enqueue(
      'PUT',
      PUT_URL,
      Array.from({ length: 4 }, () => putRespond(500, 'retry'))
    );
    const { result } = await renderList();
    const first = startToggle(result);
    await step(0);
    await step(1000);
    await step(2000);
    await step(4000);
    await first;
    const release = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(200, '{}')]);
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await step(0);
    expect(putJournal()).toHaveLength(5);
    const second = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(5);
    expect(currentItem().isPurchased).toBe(false);
    release(putRespond(500, 'retry'));
    await step(0);
    await second;
    await step(10000);
    expect(putJournal()).toHaveLength(6);
    expect(putJournal()[5].body).toEqual({ isPurchased: false });
    expect(currentItem().isPurchased).toBe(false);
  });
});

describe('rollback isolation checkpoints (AGE-1646)', () => {
  it.each(['sibling', 'deleted'] as const)(
    'permanent failure preserves concurrent %s changes',
    async (scenario) => {
      spyDialogs();
      const { result } = await renderList();
      const releasePut = holdNext('PUT', PUT_URL);
      const releaseReload = holdNext('GET', LIST_URL);
      const done = startToggle(result);
      await step(0);
      queryClient.setQueryData<ListData>(queryKeys.list('list-1'), (old) => {
        if (!old) throw new Error('missing list');
        return {
          ...old,
          items: old.items
            .filter((item) => scenario !== 'deleted' || item.id !== 'item-1')
            .map((item) =>
              item.id === 'item-2' ? { ...item, note: 'concurrent note', isPurchased: false } : item
            ),
        };
      });
      releasePut(putRespond(401, 'denied'));
      await step(0);
      expect(hasItem()).toBe(scenario !== 'deleted');
      if (scenario === 'sibling') expect(currentItem().isPurchased).toBe(false);
      expect(currentItem('item-2').note).toBe('concurrent note');
      expect(currentItem('item-2').isPurchased).toBe(false);
      expect(putJournal().map((entry) => entry.body)).toEqual([{ isPurchased: true }]);
      releaseReload();
      await step(0);
      await done;
    }
  );
});

describe('fresh handoff and late failure checkpoints (AGE-1646)', () => {
  it('keeps store lookup free of subscriptions until activation', () => {
    const client = new QueryClient();
    const subscribe = vi.spyOn(client.getQueryCache(), 'subscribe');
    const store = purchaseIntentStore(client);
    expect(subscribe).not.toHaveBeenCalled();
    store.activate();
    expect(subscribe).toHaveBeenCalledOnce();
    store.dispose();
  });

  it('does not subscribe when a hook render never commits', () => {
    const subscribe = vi.spyOn(queryClient.getQueryCache(), 'subscribe');
    function Consumer() {
      useShoppingListItems('list-1');
      return null;
    }
    renderToString(wrapper({ children: <Consumer /> }));
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('prunes reconciled entries on list eviction while a provider is retained', async () => {
    const { result } = await renderList();
    const store = purchaseIntentStore(queryClient);
    store.retainProvider();
    enqueue('PUT', PUT_URL, [putRespond(204, null)]);
    const first = startToggle(result);
    await step(0);
    await first;
    await step(0);
    const lists = (store as unknown as { lists: Map<string, unknown> }).lists;
    expect(lists.has('list-1')).toBe(true);
    queryClient.removeQueries({ queryKey: queryKeys.list('list-1') });
    expect(lists.has('list-1')).toBe(false);
    store.dispose();
  });

  it('retains an unresolved intent on list eviction', async () => {
    const { result } = await renderList();
    const store = purchaseIntentStore(queryClient);
    store.retainProvider();
    const release = holdNext('PUT', PUT_URL);
    const pending = startToggle(result);
    await step(0);
    queryClient.removeQueries({ queryKey: queryKeys.list('list-1') });
    const lists = (store as unknown as { lists: Map<string, unknown> }).lists;
    expect(lists.has('list-1')).toBe(true);
    release(putRespond(204, null));
    await step(0);
    await pending;
    store.dispose();
  });
  it('starts the next PUT while the failed cycle holds its required GET', async () => {
    const dialogs = spyDialogs();
    const { result } = await renderList();
    enqueue('PUT', PUT_URL, [putRespond(401, 'denied')]);
    const reload = holdNext('GET', LIST_URL);
    const first = startToggle(result);
    await step(0);
    const nextPut = holdNext('PUT', PUT_URL);
    const second = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(2);
    reload();
    await step(0);
    expect(dialogs.alert).not.toHaveBeenCalled();
    nextPut(putRespond(204, null));
    await step(0);
    await Promise.all([first, second]);
  });
  it('uses the fresh post-ACK read as baseline for a later permanent failure', async () => {
    spyDialogs();
    const { result } = await renderList();
    enqueue('PUT', PUT_URL, [putRespond(204, null)]);
    const fresh: ListData = {
      ...makeListData(),
      items: [{ ...makeListData().items[0], note: 'fresh' }, makeListData().items[1]],
    };
    enqueue('GET', LIST_URL, [putRespond(200, JSON.stringify(fresh))]);
    const first = startToggle(result);
    await step(0);
    await first;
    await step(0);
    expect(currentItem().isPurchased).toBe(false);
    expect(currentItem().note).toBe('fresh');
    const release = holdNext('PUT', PUT_URL);
    const reload = holdNext('GET', LIST_URL);
    const second = startToggle(result);
    await step(0);
    expect(currentItem().isPurchased).toBe(true);
    release(putRespond(401, 'denied'));
    await step(0);
    expect(currentItem().isPurchased).toBe(false);
    expect(currentItem().note).toBe('fresh');
    expect(currentItem('item-2')).toEqual(fresh.items[1]);
    expect(putJournal().map((entry) => entry.body)).toEqual([
      { isPurchased: true },
      { isPurchased: true },
    ]);
    reload();
    await step(0);
    await second;
  });

  it('keeps the newer revision through an old failure and held GET', async () => {
    spyDialogs();
    const { result } = await renderList();
    const oldGet = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    const oldPut = holdNext('PUT', PUT_URL);
    const newPut = holdNext('PUT', PUT_URL);
    const first = startToggle(result);
    await step(0);
    const second = startToggle(result);
    await step(0);
    oldPut(putRespond(401, 'denied'));
    await step(0);
    expect(putJournal().map((entry) => entry.body)).toEqual([
      { isPurchased: true },
      { isPurchased: false },
    ]);
    expect(currentItem().isPurchased).toBe(false);
    const stale: ListData = {
      ...makeListData(),
      items: [
        { ...makeListData().items[0], isPurchased: true, note: 'stale' },
        makeListData().items[1],
      ],
    };
    oldGet(putRespond(200, JSON.stringify(stale)));
    await step(0);
    expect(currentItem().isPurchased).toBe(false);
    expect(currentItem('item-2')).toEqual(stale.items[1]);
    newPut(putRespond(204, null));
    await step(0);
    await Promise.all([first, second]);
    await step(10000);
    expect(putJournal()).toHaveLength(2);
  });
});

describe('independent ACK and GET generations (AGE-1646)', () => {
  it('keeps the ACK baseline through permanent failure and a stale read when reload fails', async () => {
    spyDialogs();
    const { result } = await renderList();
    const staleRead = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    enqueue('PUT', PUT_URL, [putRespond(204, null), putRespond(401, 'denied')]);
    const first = startToggle(result);
    await step(0);
    const second = startToggle(result);
    await step(0);
    expect(currentItem().isPurchased).toBe(true);
    const stale = makeListData();
    stale.items[0].note = 'unrelated stale field';
    enqueue('GET', LIST_URL, [putRespond(500, 'reload failed')]);
    staleRead(putRespond(200, JSON.stringify(stale)));
    await step(0);
    await Promise.all([first, second]);
    expect(currentItem().isPurchased).toBe(true);
    expect(currentItem().note).toBe('unrelated stale field');
    expect(putJournal()).toHaveLength(2);
  });

  it('uses a read started before the first toggle as baseline when it applies during PUT', async () => {
    spyDialogs();
    const { result } = await renderList();
    const read = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    const put = holdNext('PUT', PUT_URL);
    const toggle = startToggle(result);
    await step(0);
    const fresh = makeListData();
    fresh.items[0] = { ...fresh.items[0], isPurchased: true, note: 'server read' };
    read(putRespond(200, JSON.stringify(fresh)));
    await step(0);
    expect(currentItem().note).toBe('server read');
    enqueue('GET', LIST_URL, [putRespond(500, 'reload failed')]);
    put(putRespond(401, 'denied'));
    await step(0);
    await toggle;
    expect(currentItem().isPurchased).toBe(true);
    expect(putJournal()).toHaveLength(1);
  });
  it('reconciles a rearmed ACK with a new read after an older held read', async () => {
    spyDialogs();
    enqueue(
      'PUT',
      PUT_URL,
      Array.from({ length: 4 }, () => putRespond(500, 'retry'))
    );
    const { result } = await renderList();
    const initial = startToggle(result);
    await step(0);
    await step(1000);
    await step(2000);
    await step(4000);
    await initial;
    expect(result.current.isCompleteDisabled).toBe(true);
    const oldRead = holdNext('GET', LIST_URL);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    const rearm = holdNext('PUT', PUT_URL);
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await step(0);
    const beforeAck = getCount();
    const freshRead = holdNext('GET', LIST_URL);
    rearm(putRespond(200, '{}'));
    await step(0);
    expect(getCount()).toBe(beforeAck);
    expect(result.current.isItemBusy('item-1')).toBe(true);
    oldRead(putRespond(200, JSON.stringify(makeListData())));
    await step(0);
    expect(getCount()).toBe(beforeAck + 1);
    expect(currentItem().isPurchased).toBe(true);
    expect(result.current.isItemBusy('item-1')).toBe(true);
    freshRead();
    await step(0);
    expect(result.current.isCompleteDisabled).toBe(false);
    expect(putJournal()).toHaveLength(5);
    // A subsequent server value is visible after the confirmed overlay hands off.
    serverState.items[0].isPurchased = false;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    });
    expect(currentItem().isPurchased).toBe(false);
  });
  it('hands off only the item ACKed before a held read, then hands off the later item', async () => {
    const { result } = await renderList();
    const oldRead = holdNext('GET', LIST_URL);
    enqueue('PUT', PUT_URL, [putRespond(204, null)]);
    const first = startToggle(result);
    await step(0);
    expect(getCount()).toBe(2);
    const laterRead = holdNext('GET', LIST_URL);
    enqueue('PUT', ITEM2_URL, [putRespond(204, null)]);
    const second = result.current.togglePurchased('item-2');
    await step(0);
    expect(currentItem().isPurchased).toBe(true);
    expect(currentItem('item-2').isPurchased).toBe(false);
    const snapshot = makeListData();
    oldRead(putRespond(200, JSON.stringify(snapshot)));
    await step(0);
    expect(currentItem().isPurchased).toBe(false);
    expect(currentItem('item-2').isPurchased).toBe(false);
    expect(putJournal().map(({ url, body }) => [url, body])).toEqual([
      [PUT_URL, { isPurchased: true }],
      [ITEM2_URL, { isPurchased: false }],
    ]);
    laterRead(putRespond(200, JSON.stringify(snapshot)));
    await step(0);
    await Promise.all([first, second]);
    expect(currentItem('item-2').isPurchased).toBe(true);
    await step(10000);
    expect(putJournal()).toHaveLength(2);
  });

  it('protects a newer ACK from an older read and earlier cleanup until a fresh handoff', async () => {
    spyDialogs();
    const { result } = await renderList();
    const oldRead = holdNext('GET', LIST_URL);
    enqueue('PUT', PUT_URL, [putRespond(204, null), putRespond(204, null)]);
    const first = startToggle(result);
    await step(0);
    expect(getCount()).toBe(2);
    const laterRead = holdNext('GET', LIST_URL);
    const second = startToggle(result);
    await step(0);
    expect(currentItem().isPurchased).toBe(false);
    const stale = makeListData();
    stale.items[0] = { ...stale.items[0], isPurchased: true, note: 'old read' };
    oldRead(putRespond(200, JSON.stringify(stale)));
    await step(0);
    await first; // The earlier toggle's refresh and cleanup have completed.
    expect(currentItem().isPurchased).toBe(false);
    expect(currentItem().note).toBe('old read');
    expect(putJournal().map(({ body }) => body)).toEqual([
      { isPurchased: true },
      { isPurchased: false },
    ]);
    laterRead(putRespond(500, 'failed read'));
    await step(0);
    await Promise.all([first, second]);
    expect(currentItem().isPurchased).toBe(false);
    expect(putJournal()).toHaveLength(2);
    enqueue('GET', LIST_URL, [putRespond(200, JSON.stringify(stale))]);
    void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
    await step(0);
    expect(currentItem().isPurchased).toBe(true);
    expect(putJournal()).toHaveLength(2);
    const reload = holdNext('GET', LIST_URL);
    enqueue('PUT', PUT_URL, [putRespond(401, 'denied')]);
    const third = startToggle(result);
    await step(0);
    expect(currentItem().isPurchased).toBe(true); // rollback uses the fresh GET baseline
    expect(putJournal().map(({ body }) => body)).toEqual([
      { isPurchased: true },
      { isPurchased: false },
      { isPurchased: false },
    ]);
    reload();
    await step(0);
    await third;
    await step(10000);
    expect(putJournal()).toHaveLength(3);
  });
});

describe('purchase cancellation on ownership loss', () => {
  it('resumes both first attempts in FIFO order after an offline start in the same session', async () => {
    const { result } = await renderList();
    const store = purchaseIntentStore(queryClient);
    store.observeSession('authenticated', 'A');
    onlineManager.setOnline(false);
    const release = holdNext('PUT', PUT_URL);
    enqueue('PUT', PUT_URL, [putRespond(204, null)]);
    const first = startToggle(result);
    const second = startToggle(result);
    await step(10000);
    expect(putJournal()).toEqual([]);

    store.suspendSession();
    onlineManager.setOnline(true);
    await step(0);
    expect(putJournal()).toEqual([]);
    store.observeSession('authenticated', 'A');
    await step(0);
    expect(putJournal().map(({ body }) => body)).toEqual([{ isPurchased: true }]);
    release(putRespond(204, null));
    await step(0);
    await Promise.all([first, second]);
    await step(10000);
    expect(putJournal().map(({ body }) => body)).toEqual([
      { isPurchased: true },
      { isPurchased: false },
    ]);
    expect(currentItem().isPurchased).toBe(false);
  });

  it.each([204, 403])(
    'suppresses the old follow-up after PUT %s and a held GET',
    async (status) => {
      const { result } = await renderList();
      const store = purchaseIntentStore(queryClient);
      store.observeSession('authenticated', 'A');
      const dialogs = spyDialogs();
      const release = holdNext('GET', LIST_URL);
      void queryClient.refetchQueries({ queryKey: queryKeys.list('list-1') });
      await step(0);
      expect(getCount()).toBe(2);
      enqueue('PUT', PUT_URL, [putRespond(status, null)]);
      let settled = false;
      const toggle = startToggle(result).then(() => {
        settled = true;
      });
      await step(0);
      expect(putJournal()).toHaveLength(1);
      expect(settled).toBe(false);

      store.observeSession('authenticated', 'B');
      const key = queryKeys.list('list-1');
      expect(queryClient.getQueryData(key)).toBeUndefined();
      const newOwnerList = { ...makeListData(), name: 'B list' };
      queryClient.setQueryData(key, newOwnerList);
      const invalidations = invalidateSpy.mock.calls.length;
      release();
      await step(0);
      await toggle;
      expect(getCount()).toBe(2);
      expect(invalidateSpy).toHaveBeenCalledTimes(invalidations);
      expect(queryClient.getQueryData(key)).toEqual(newOwnerList);
      expect(dialogs.alert).not.toHaveBeenCalled();
    }
  );

  it.each(['reset', 'dispose'])('settles paused active and queued toggles on %s', async (mode) => {
    const { result } = await renderList();
    const store = purchaseIntentStore(queryClient);
    store.observeSession('authenticated', 'A');
    const dialogs = spyDialogs();
    onlineManager.setOnline(false);
    let firstDone = false;
    let secondDone = false;
    const first = startToggle(result).then(() => {
      firstDone = true;
    });
    const second = startToggle(result).then(() => {
      secondDone = true;
    });
    await step(0);
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);
    const [mutation] = queryClient.getMutationCache().getAll();
    expect(mutation?.state.status).toBe('pending');
    store.observeSession('authenticated', 'A');
    await step(0);
    expect(firstDone || secondDone).toBe(false);
    expect(putJournal()).toHaveLength(0);
    if (mode === 'reset') store.observeSession('authenticated', 'B');
    else store.dispose();
    await act(async () => {
      await Promise.all([first, second]);
    });
    expect(firstDone && secondDone).toBe(true);
    await step(0);
    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(onlineManager.isOnline()).toBe(false);
    expect(mutation.state.status).toBe('error');
    expect(mutation.state.isPaused).toBe(false);
    const invalidations = invalidateSpy.mock.calls.length;
    onlineManager.setOnline(true);
    await step(0);
    expect(putJournal()).toHaveLength(0);
    expect(invalidateSpy).toHaveBeenCalledTimes(invalidations);
    expect(dialogs.alert).not.toHaveBeenCalled();
  });
});

describe('Poco reconnect and refresh regressions', () => {
  async function exhaustPurchase() {
    spyDialogs();
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putReject(), putReject()]);
    const mounted = await renderList();
    const done = startToggle(mounted.result);
    await step(7000);
    await done;
    expect(putJournal()).toHaveLength(4);
    expect(currentItem().isPurchased).toBe(true);
    return mounted;
  }

  function reconnect() {
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
  }

  it('blocks direct Complete after an exhausted uncheck has unlocked the row', async () => {
    setServerItem('item-1', { isPurchased: true });
    spyDialogs();
    const { result } = await renderList();
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putReject(), putReject()]);
    enqueue('POST', HISTORY_URL, [putRespond(200, '{}')]);
    const done = startToggle(result);
    await step(7000);
    await done;
    await step(1);
    expect(result.current.isItemBusy('item-1')).toBe(false);
    expect(currentItem().isPurchased).toBe(false);
    await act(() => result.current.completeList());
    expect(methodJournal('POST')).toEqual([]);
    expect(result.current.isCompleteDisabled).toBe(true);
  });

  it('B2 retires confirmed intent only when a fresh GET omits the row', async () => {
    const { result } = await renderList();
    const store = purchaseIntentStore(queryClient);
    const listKey = queryKeys.list('list-1');
    const lists = (store as unknown as { lists: Map<string, unknown> }).lists;
    const withoutRow = makeListData();
    withoutRow.items.shift();
    const stale = holdNext('GET', LIST_URL);
    const oldRead = queryClient.refetchQueries({ queryKey: listKey });
    await step(0);
    enqueue('PUT', PUT_URL, [putRespond(204, null)]);
    const done = startToggle(result);
    await step(0);
    const fresh = holdNext('GET', LIST_URL);
    stale(putRespond(200, JSON.stringify(withoutRow)));
    await step(0);
    await oldRead;
    expect(lists.has('list-1')).toBe(true);
    fresh(putRespond(200, JSON.stringify(withoutRow)));
    await step(0);
    await done;
    expect(lists.has('list-1')).toBe(false);
    serverState = makeListData();
    void queryClient.refetchQueries({ queryKey: listKey });
    await step(0);
    expect(currentItem().isPurchased).toBe(false);
    reconnect();
    await step(0);
    expect(putJournal()).toHaveLength(1);
  });

  it('B1 starts the next purchase while the required rearm GET holds the row', async () => {
    const { result } = await exhaustPurchase();
    const requiredRead = holdNext('GET', LIST_URL);
    enqueue('PUT', PUT_URL, [putRespond(204, null), putRespond(204, null)]);
    const before = getCount();
    reconnect();
    await step(0);
    expect(putJournal()).toHaveLength(5);
    expect(getCount()).toBe(before + 1);
    const removal = result.current.removeItem('item-1');
    const note = result.current.updateNote('item-1', 'blocked');
    await step(0);
    expect(deleteUrls()).toEqual([]);
    expect(noteWrites()).toEqual([]);
    await Promise.all([removal, note]);

    const next = startToggle(result);
    await step(0);
    expect(putJournal()).toHaveLength(6);
    expect(putJournal()[5].body).toEqual({ isPurchased: false });

    const nextRead = holdNext('GET', LIST_URL);
    const snapshot = makeListData();
    snapshot.items[0] = { ...snapshot.items[0], isPurchased: true, note: 'older GET' };
    requiredRead(putRespond(200, JSON.stringify(snapshot)));
    await step(0);
    expect(getCount()).toBe(before + 2);
    expect(currentItem()).toMatchObject({ isPurchased: false, note: 'older GET' });
    expect(result.current.isItemBusy('item-1')).toBe(true);
    setServerItem('item-1', { isPurchased: true, note: SERVER_NOTE });
    nextRead();
    await step(0);
    await next;
    expect(currentItem()).toMatchObject({ isPurchased: true, note: SERVER_NOTE });
    await step(1);
    expect(result.current.isItemBusy('item-1')).toBe(false);
  });

  it('releases the rearm lease and settles its TanStack mutation on offline disposal', async () => {
    const { result } = await exhaustPurchase();
    const store = purchaseIntentStore(queryClient);
    enqueue('PUT', PUT_URL, [putReject()]);
    reconnect();
    await step(0);
    expect(putJournal()).toHaveLength(5);
    onlineManager.setOnline(false);
    await step(1000);
    await step(1);
    const pending = queryClient.getMutationCache().getAll().at(-1);
    expect(pending?.state.status).toBe('pending');
    expect(result.current.isItemBusy('item-1')).toBe(true);
    store.dispose();
    await step(1);
    expect(onlineManager.isOnline()).toBe(false);
    expect(pending?.state.status).toBe('error');
    expect(result.current.isItemBusy('item-1')).toBe(false);
    onlineManager.setOnline(true);
    await step(10000);
    expect(putJournal()).toHaveLength(5);
  });

  it('B2 keeps an exhausted uncheck blocked through a stale omission until a fresh GET', async () => {
    setServerItem('item-1', { isPurchased: true });
    spyDialogs();
    const { result } = await renderList();
    enqueue('PUT', PUT_URL, [putReject(), putReject(), putReject(), putReject()]);
    const done = startToggle(result);
    await step(3000);
    const stale = holdNext('GET', LIST_URL);
    void queryClient.refetchQueries({ queryKey: queryKeys.list('list-1') });
    await step(4000);
    expect(putJournal()).toHaveLength(4);
    const fresh = holdNext('GET', LIST_URL);
    serverState.items.shift();
    stale();
    await step(1);
    expect(hasItem()).toBe(false);
    expect(result.current.isCompleteDisabled).toBe(true);
    reconnect();
    await step(0);
    expect(putJournal()).toHaveLength(4);
    fresh();
    await step(1);
    await done;
    expect(result.current.isCompleteDisabled).toBe(false);
    expect(putJournal()).toHaveLength(4);
  });

  it.each(['existing', 'deleted', 'old owner'])(
    'B2 preserves at most one reconnect through GC for an %s row',
    async (scenario) => {
      queryClient.setQueryDefaults(queryKeys.list('list-1'), { gcTime: 10 });
      const store = purchaseIntentStore(queryClient);
      const lists = (store as unknown as { lists: Map<string, unknown> }).lists;
      store.retainProvider();
      store.observeSession('authenticated', 'A');
      try {
        const first = await exhaustPurchase();
        first.unmount();
        await step(10);
        expect(queryClient.getQueryData(queryKeys.list('list-1'))).toBeUndefined();
        expect(lists.has('list-1')).toBe(true);
        reconnect();
        reconnect();
        await step(0);
        expect(putJournal()).toHaveLength(4);

        if (scenario === 'deleted') {
          serverState.items = serverState.items.filter(({ id }) => id !== 'item-1');
        } else if (scenario === 'old owner') {
          store.observeSession('authenticated', 'B');
        }

        enqueue('GET', LIST_URL, [putRespond(500, 'offline read failed')]);
        await renderList();
        expect(putJournal()).toHaveLength(4);
        if (scenario !== 'old owner') expect(lists.has('list-1')).toBe(true);
        if (scenario === 'deleted') {
          const malformed = { ...serverState, items: [{ isPurchased: false }] };
          enqueue('GET', LIST_URL, [putRespond(200, JSON.stringify(malformed))]);
          void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
          await step(0);
          expect(queryClient.getQueryData(queryKeys.list('list-1'))).toBeUndefined();
          expect(lists.has('list-1')).toBe(true);
        }
        const confirm = holdNext('GET', LIST_URL);
        void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
        await step(0);
        expect(putJournal()).toHaveLength(4);
        enqueue('PUT', PUT_URL, [putRespond(204, null)]);
        confirm();
        await step(0);
        expect(hasItem()).toBe(scenario !== 'deleted');
        expect(putJournal()).toHaveLength(scenario === 'existing' ? 5 : 4);
        if (scenario === 'existing') {
          expect(putJournal()[4].body).toEqual({ isPurchased: true });
        }
        await step(10000);
        expect(putJournal()).toHaveLength(scenario === 'existing' ? 5 : 4);
        if (scenario === 'deleted') {
          expect(lists.has('list-1')).toBe(false);
          serverState = makeListData();
          void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
          await step(0);
          expect(hasItem()).toBe(true);
          expect(currentItem().isPurchased).toBe(false);
          reconnect();
          await step(0);
          expect(putJournal()).toHaveLength(4);
        }
      } finally {
        store.dispose();
      }
    }
  );

  it.each([
    { scenario: 'success' },
    { scenario: '503 before recovery', failure: putRespond(503, null) },
    { scenario: 'transport error before recovery', failure: putReject() },
    { scenario: 'invalid JSON before recovery', failure: putRespond(200, '<html>') },
    { scenario: 'confirmed sign-out', signOut: true },
  ])(
    'B3 checks purchase ownership through the real keyed SessionProvider ($scenario)',
    async ({ failure, signOut }) => {
      let list!: ReturnType<typeof useShoppingListItems>;
      let mounts = 0;
      function Consumer() {
        queryClient = useQueryClient();
        const { status } = useSession();
        list = useShoppingListItems('list-1', status === 'authenticated');
        const refresh = useRequestSessionRefresh();
        useEffect(() => {
          mounts++;
        }, []);
        return <button onClick={refresh}>Refresh session</button>;
      }

      const session = putRespond(
        200,
        JSON.stringify({ user: { id: 'A' }, expires: '2030-01-01T00:00:00.000Z' })
      );
      enqueue('GET', SESSION_URL, [session]);
      const view = render(
        <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
          <Providers>
            <Consumer />
          </Providers>
        </NextIntlClientProvider>
      );
      await step(0);
      const client = queryClient;
      const store = purchaseIntentStore(client);
      const ownerRead = store.beginRead('list-1');
      const release = holdNext('PUT', PUT_URL);
      const purchase = list.togglePurchased('item-1');
      await step(0);
      expect(putJournal()).toHaveLength(1);
      const queued = list.togglePurchased('item-1');
      await step(0);
      expect(putJournal()).toHaveLength(1);

      const beforeRefresh = mounts;
      const releaseSession = holdNext('GET', SESSION_URL);
      fireEvent.click(view.getByRole('button', { name: 'Refresh session' }));
      await step(0);
      expect(view.queryByRole('button', { name: 'Refresh session' })).not.toBeInTheDocument();
      expect(putJournal()).toHaveLength(1);
      if (signOut) {
        releaseSession(putRespond(200, '{}'));
        await step(0);
        expect(queryClient).not.toBe(client);
        expect(client.getQueryCache().getAll()).toHaveLength(0);
        release(putRespond(204, null));
        await step(0);
        await Promise.all([purchase, queued]);
        expect(putJournal()).toHaveLength(1);
        return;
      }
      if (failure) {
        releaseSession(failure);
        await step(0);
        expect(view.queryByRole('button', { name: 'Refresh session' })).not.toBeInTheDocument();
        expect(store.beginRead('list-1').epoch).toBe(ownerRead.epoch);
        expect(putJournal()).toHaveLength(1);
        enqueue('GET', SESSION_URL, [session]);
        fireEvent(window, new Event('online'));
      } else {
        releaseSession(session);
      }
      await step(0);
      expect(mounts).toBe(beforeRefresh + 1);
      expect(queryClient).toBe(client);
      expect(journal.filter(({ url }) => url === SESSION_URL)).toHaveLength(failure ? 3 : 2);
      expect(currentItem().isPurchased).toBe(false);
      expect.soft(store.beginRead('list-1').epoch).toBe(ownerRead.epoch);
      expect(putJournal()).toHaveLength(1);
      setServerItem('item-1', { isPurchased: true, note: SERVER_NOTE });
      void queryClient.invalidateQueries({ queryKey: queryKeys.list('list-1') });
      await step(0);
      expect.soft(currentItem()).toMatchObject({ isPurchased: false, note: SERVER_NOTE });

      enqueue('PUT', PUT_URL, [putRespond(204, null)]);
      release(putRespond(204, null));
      await step(0);
      await Promise.all([purchase, queued]);
      expect
        .soft(putJournal().map(({ body }) => body))
        .toEqual([{ isPurchased: true }, { isPurchased: false }]);
      expect(currentItem().isPurchased).toBe(false);
    }
  );
});
