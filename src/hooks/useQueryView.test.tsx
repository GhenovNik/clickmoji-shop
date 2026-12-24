import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager, useQuery } from '@tanstack/react-query';
import { useQueryView, type QueryView } from './useQueryView';

type Answer = () => Promise<string[]>;
const empty: Answer = async () => [];
const never: Answer = () => new Promise(() => {});
const failed: Answer = async () => {
  throw new Error('down');
};

const rowsKey = (name: string) => ['rows', name];
let client: QueryClient;
let answer: ReturnType<typeof vi.fn<Answer>>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
  answer = vi.fn(empty);
});

afterEach(() => {
  focusManager.setFocused(undefined);
  client.clear();
});

/** Every value the hook has given is kept, so a flicker of one render is seen too. */
function show(initial: { name: string; ownWrite?: boolean; staleTime?: number }) {
  const seen: QueryView[] = [];
  const view = renderHook(
    ({ name, ownWrite, staleTime }: typeof initial) => {
      const queryKey = rowsKey(name);
      const query = useQuery({
        queryKey,
        queryFn: () => answer(),
        refetchOnWindowFocus: true,
        ...(staleTime !== undefined && { staleTime }),
      });
      const now = useQueryView(query, queryKey, { empty: !query.data?.length, ownWrite });
      seen.push(now);
      return now;
    },
    {
      initialProps: initial,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  return { ...view, seen };
}

async function showEmpty(initial: Parameters<typeof show>[0]) {
  const view = show(initial);
  await waitFor(() => expect(view.result.current).toBe('ready'));
  view.seen.length = 0;
  return view;
}

const invalidate = (name = 'a') =>
  act(async () => void client.invalidateQueries({ queryKey: rowsKey(name) }));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe('an empty answer after a write elsewhere', () => {
  it('is unknown until the new answer', async () => {
    const { result } = await showEmpty({ name: 'a' });
    let give!: (rows: string[]) => void;
    answer.mockImplementation(() => new Promise((resolve) => (give = resolve)));
    await invalidate();
    await waitFor(() => expect(result.current).toBe('loading'));
    await act(async () => give([]));
    await waitFor(() => expect(result.current).toBe('ready'));
  });

  it('is unknown when the refresh fails, at once or later', async () => {
    const { result } = await showEmpty({ name: 'a' });
    answer.mockImplementation(failed);
    await invalidate();
    await settle();
    expect(result.current).toBe('failed');
  });

  it('is unknown also when an ordinary refresh had failed before the write', async () => {
    const { result } = await showEmpty({ name: 'a' });
    answer.mockImplementation(failed);
    await act(() => client.refetchQueries({ queryKey: rowsKey('a') }));
    await settle();
    expect(result.current).toBe('ready');

    answer.mockImplementation(never);
    await invalidate();
    await waitFor(() => expect(result.current).toBe('loading'));
  });
});

it('does not pass the confirmation of one key to another one with the same time', async () => {
  const at = Date.now();
  client.setQueryData(rowsKey('a'), [], { updatedAt: at });
  client.setQueryData(rowsKey('b'), [], { updatedAt: at });
  await client.invalidateQueries({ queryKey: rowsKey('b') });
  answer.mockImplementation(never);

  const { result, rerender, seen } = show({ name: 'a' });
  expect(result.current).toBe('ready');
  seen.length = 0;
  rerender({ name: 'b' });
  expect(client.getQueryState(rowsKey('b'))?.dataUpdatedAt).toBe(at);
  expect(new Set(seen)).toEqual(new Set(['loading']));
});

describe('an ordinary background refresh of a really empty answer', () => {
  it.each([
    ['is running', never],
    ['fails', failed],
    ['succeeds', empty],
  ])('does not take "empty" back while the refresh on focus %s', async (_name, next) => {
    const { seen } = await showEmpty({ name: 'a', staleTime: 0 });
    answer.mockImplementation(next);
    const before = answer.mock.calls.length;
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(answer.mock.calls.length).toBe(before + 1));
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(['ready']));
  });
});

describe('the own write of the screen', () => {
  it.each([
    ['is running', never],
    ['fails', failed],
    ['succeeds', empty],
  ])('keeps "empty" while the refresh after it %s, and after the lock', async (_name, next) => {
    answer.mockImplementation(async () => ['last']);
    const { rerender, seen } = await showEmpty({ name: 'a', ownWrite: true });
    answer.mockImplementation(next);
    await act(async () => {
      client.setQueryData(rowsKey('a'), []);
      void client.invalidateQueries({ queryKey: rowsKey('a') });
    });
    await settle();
    rerender({ name: 'a', ownWrite: false });
    await settle();
    expect(new Set(seen)).toEqual(new Set(['ready']));
  });
});
