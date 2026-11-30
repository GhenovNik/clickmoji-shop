import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { SessionObserver } from './QueryProvider';
import { queryKeys } from '@/lib/query-keys';

const session = vi.hoisted(() => ({ status: 'authenticated', id: 'A' as string | null }));
vi.mock('next-auth/react', () => ({
  SessionProvider: ({ children }: { children: React.ReactNode }) => children,
  useSession: () => ({
    status: session.status,
    data: session.id ? { user: { id: session.id } } : null,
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

import { act, waitFor } from '@testing-library/react';
import { onlineManager, useQuery, useQueryClient } from '@tanstack/react-query';
import Providers from '@/components/Providers';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import type { ListData } from '@/hooks/useShoppingListItems';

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
  it('never renders A data under B, and keeps the client during a same-account refresh', () => {
    session.status = 'authenticated';
    session.id = 'A';
    const snapshots: Array<{ id: string | null; values: unknown[] }> = [];
    let client!: QueryClient;
    function Consumer() {
      client = useQueryClient();
      const values = [queryKeys.list('x'), ['lists'], ['history'], ['favorites']].map(
        (key) => useQuery({ queryKey: key, queryFn: async () => 'network', enabled: false }).data
      );
      snapshots.push({ id: session.id, values });
      return <div>{values.map((value) => String(value ?? '-')).join(',')}</div>;
    }
    const tree = () => (
      <Providers>
        <Consumer />
      </Providers>
    );
    const view = render(tree());
    const a = client;
    for (const key of [queryKeys.list('x'), ['lists'], ['history'], ['favorites']]) {
      a.setQueryData(key, 'A');
    }
    view.rerender(tree());
    session.status = 'loading';
    session.id = null;
    view.rerender(tree());
    session.status = 'authenticated';
    session.id = 'A';
    view.rerender(tree());
    expect(client).toBe(a);
    session.id = 'B';
    view.rerender(tree());
    expect(client).not.toBe(a);
    expect(
      snapshots
        .filter((snapshot) => snapshot.id === 'B')
        .every((snapshot) => snapshot.values.every((value) => value !== 'A'))
    ).toBe(true);
    view.unmount();
  });
});
