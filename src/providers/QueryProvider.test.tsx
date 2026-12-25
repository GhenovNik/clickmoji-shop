import { act, render, waitFor } from '@testing-library/react';
import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SessionObserver } from './QueryProvider';
import { queryKeys } from '@/lib/query-keys';
import Providers from '@/components/Providers';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import type { ListData } from '@/hooks/useShoppingListItems';

const session = vi.hoisted(() => ({
  status: 'authenticated',
  id: 'A' as string | null,
  isGuest: false,
}));
vi.mock('next-auth/react', () => ({
  SessionProvider: ({ children }: { children: React.ReactNode }) => children,
  useSession: () => ({
    status: session.status,
    data: session.id ? { user: { id: session.id, isGuest: session.isGuest } } : null,
  }),
}));

describe('session ownership observer', () => {
  it('preserves a refresh of the same identity and clears list data on switch and logout without consumers', () => {
    const client = new QueryClient();
    session.status = 'authenticated';
    session.id = 'A';
    const view = render(
      <QueryClientProvider client={client}>
        <SessionObserver />
      </QueryClientProvider>
    );
    const other = new QueryClient();
    other.setQueryData(queryKeys.list('x'), { marker: 'other' });
    client.setQueryData(queryKeys.list('x'), { marker: 'A' });
    session.status = 'loading';
    session.id = null;
    view.rerender(
      <QueryClientProvider client={client}>
        <SessionObserver />
      </QueryClientProvider>
    );
    session.status = 'authenticated';
    session.id = 'A';
    view.rerender(
      <QueryClientProvider client={client}>
        <SessionObserver />
      </QueryClientProvider>
    );
    expect(client.getQueryData(queryKeys.list('x'))).toEqual({ marker: 'A' });
    session.id = 'B';
    view.rerender(
      <QueryClientProvider client={client}>
        <SessionObserver />
      </QueryClientProvider>
    );
    expect(client.getQueryData(queryKeys.list('x'))).toBeUndefined();
    expect(other.getQueryData(queryKeys.list('x'))).toEqual({ marker: 'other' });
    client.setQueryData(queryKeys.list('x'), { marker: 'B' });
    session.status = 'unauthenticated';
    session.id = null;
    view.rerender(
      <QueryClientProvider client={client}>
        <SessionObserver />
      </QueryClientProvider>
    );
    expect(client.getQueryData(queryKeys.list('x'))).toBeUndefined();
    view.unmount();
    client.clear();
    other.clear();
  });
});

describe('QueryProvider ownership without list consumers', () => {
  it.each(['logout', 'A-B-A'])('invalidates a deferred dispatch on %s', async (transition) => {
    session.status = 'authenticated';
    session.id = 'A';
    let client!: QueryClient;
    function CaptureClient() {
      client = useQueryClient();
      return null;
    }
    const view = render(
      <Providers>
        <CaptureClient />
      </Providers>
    );
    const rerender = () =>
      view.rerender(
        <Providers>
          <CaptureClient />
        </Providers>
      );
    client.setQueryData(queryKeys.list('x'), {
      items: [{ id: 'item', isPurchased: false }],
    } as ListData);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const execute = vi.fn(async (dispatch: () => Promise<Response>) => {
      await gate;
      return dispatch();
    });
    let done!: Promise<'ack' | 'cancelled'>;
    act(() => {
      done = purchaseIntentStore(client).toggle(
        'x',
        'item',
        execute,
        async () => {},
        async () => {},
        () => () => {},
        () => () => {}
      );
    });
    expect(execute).toHaveBeenCalledTimes(1);
    if (transition === 'logout') {
      session.status = 'unauthenticated';
      session.id = null;
      rerender();
    } else {
      session.id = 'B';
      rerender();
      session.id = 'A';
      rerender();
    }
    expect(client.getQueryData(queryKeys.list('x'))).toBeUndefined();
    await act(async () => {
      release();
      expect(await done).toBe('cancelled');
    });
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(fetchSpy).not.toHaveBeenCalled());
    expect(execute).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
    view.unmount();
    client.clear();
  });
});

describe('account-bound mounted consumers', () => {
  it.each(['A', 'B', null])(
    'hides A’s cache and defers dispatch until identity resolves to %s',
    async (nextId) => {
      session.status = 'authenticated';
      session.id = 'A';
      const keys = [
        queryKeys.list('x'),
        queryKeys.lists(),
        queryKeys.history(),
        queryKeys.favorites(),
        queryKeys.categoryProducts('x'),
      ];
      const read = vi.fn(async () => 'network');
      let client!: QueryClient;
      function Consumer() {
        client = useQueryClient();
        const values = useQueries({
          queries: keys.map((queryKey) => ({
            queryKey,
            queryFn: read,
            enabled: session.status === 'loading',
          })),
        }).map((result) => result.data);
        return <div>{values.map((value) => String(value ?? '-')).join(',')}</div>;
      }
      const tree = () => (
        <Providers>
          <Consumer />
        </Providers>
      );
      const view = render(tree());
      const a = client;
      for (const key of keys.slice(1)) a.setQueryData(key, 'A');
      a.setQueryData(queryKeys.list('x'), {
        id: 'x',
        name: 'A',
        items: [{ id: 'item', isPurchased: false }],
      });
      view.rerender(tree());
      const store = purchaseIntentStore(a);
      const { epoch } = store.beginRead('x');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 204 }));
      const execute = vi.fn(async (dispatch: () => Promise<Response>) => {
        await gate;
        return dispatch();
      });
      const done = store.toggle(
        'x',
        'item',
        execute,
        vi.fn(),
        vi.fn(),
        () => undefined,
        () => () => {}
      );
      expect(execute).toHaveBeenCalledTimes(1);
      session.status = 'loading';
      view.rerender(tree());
      let settled = false;
      void done.then(() => {
        settled = true;
      });
      try {
        await act(async () => {
          release();
        });
        expect(view.container.textContent).toBe('');
        expect(read).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(settled).toBe(false);

        session.status = nextId ? 'authenticated' : 'unauthenticated';
        session.id = nextId;
        view.rerender(tree());
        if (nextId === 'A') {
          expect(client).toBe(a);
          expect(store.beginRead('x').epoch).toBe(epoch);
          expect(await done).toBe('ack');
          expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('/api/lists/x/items/item', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: '{"isPurchased":true}',
          });
        } else {
          expect(client).not.toBe(a);
          expect(
            client
              .getQueryCache()
              .getAll()
              .every((query) => query.state.data === undefined)
          ).toBe(true);
          expect(a.getQueryCache().getAll()).toHaveLength(0);
          expect(await done).toBe('cancelled');
          expect(fetchSpy).not.toHaveBeenCalled();
        }
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
        view.unmount();
      }
    }
  );

  it('serves public content on first load without promoting the unverified cache', async () => {
    session.status = 'loading';
    session.id = null;
    let client!: QueryClient;
    function PublicContent() {
      client = useQueryClient();
      const { data } = useQuery({
        queryKey: queryKeys.categories(),
        queryFn: () => Promise.resolve('catalog'),
      });
      return <div>{data}</div>;
    }
    const tree = () => (
      <Providers>
        <PublicContent />
      </Providers>
    );
    const view = render(tree());
    expect(await view.findByText('catalog')).toBeVisible();
    const provisional = client;
    session.status = 'unauthenticated';
    view.rerender(tree());
    expect(client).not.toBe(provisional);
    expect(await view.findByText('catalog')).toBeVisible();
  });

  it('does not invalidate an in-flight list read during Strict Mode replay', async () => {
    session.status = 'authenticated';
    session.id = 'A';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi.fn();
    const data = { id: 'x', name: 'A list', items: [] };
    function Consumer() {
      const store = purchaseIntentStore(useQueryClient());
      const query = useQuery({
        queryKey: queryKeys.list('x'),
        queryFn: async () => {
          read();
          const owner = store.beginRead('x');
          await gate;
          return store.tagRead(data, owner);
        },
      });
      return <div>{query.data?.name}</div>;
    }
    const view = render(
      <StrictMode>
        <Providers>
          <Consumer />
        </Providers>
      </StrictMode>
    );
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
    });
    expect(await view.findByText('A list')).toBeVisible();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('a guest that becomes an account under the same id (AGE-2113)', () => {
  const KEYS = [
    queryKeys.lists(),
    queryKeys.list('x'),
    queryKeys.history(),
    queryKeys.favorites(),
  ] as const;

  it.each([
    ['promotion', true, false, true],
    ['the same guest again', true, true, false],
    ['the same account again', false, false, false],
  ] as const)('%s', async (_name, before, after, stale) => {
    session.status = 'authenticated';
    session.id = 'A';
    session.isGuest = before;
    let client!: QueryClient;
    function CaptureClient() {
      client = useQueryClient();
      return null;
    }
    const tree = () => (
      <Providers>
        <CaptureClient />
      </Providers>
    );
    const view = render(tree());
    const first = client;
    for (const key of KEYS) client.setQueryData(key, { items: [] });
    session.isGuest = after;
    view.rerender(tree());
    await act(async () => {});
    expect(client).toBe(first);
    expect(KEYS.map((key) => client.getQueryState(key)?.isInvalidated ?? true)).toEqual(
      KEYS.map(() => stale)
    );
    view.unmount();
    session.isGuest = false;
  });
});
