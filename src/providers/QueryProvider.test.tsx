import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { SessionObserver } from './QueryProvider';
import { queryKeys } from '@/lib/query-keys';

const session = vi.hoisted(() => ({ status: 'authenticated', id: 'A' as string | null }));
vi.mock('next-auth/react', () => ({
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
