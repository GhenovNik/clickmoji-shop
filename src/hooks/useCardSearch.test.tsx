import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { queryKeys } from '@/lib/query-keys';
import { useCardSearch, usePartSearch } from './useCardSearch';

const milk = { id: 'milk', name: 'Молоко', category: { id: 'dairy', name: 'Молочное' } };
const url = (term: string) => `/api/search?q=${encodeURIComponent(term)}&locale=ru`;
const down = () => new Response(null, { status: 500 });

let client: QueryClient;
let answers: Record<string, () => Response | Promise<Response>>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
  answers = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (asked: string) => answers[asked]())
  );
});

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <NextIntlClientProvider locale="ru" messages={{}}>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  </NextIntlClientProvider>
);
const refresh = () => act(() => client.invalidateQueries({ queryKey: queryKeys.search() }));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

it('keeps the cards of the same term when a refresh answers 500', async () => {
  answers[url('молоко')] = () => Response.json([milk]);
  const { result } = renderHook(() => useCardSearch('молоко'), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('ready'));

  answers[url('молоко')] = down;
  await refresh();
  await settle();
  expect(client.getQueryState(queryKeys.searchQuery('молоко', 'ru'))?.status).toBe('error');
  expect(result.current).toEqual({ status: 'ready', cards: [milk] });

  // The next request after the failed one does not take them away either.
  answers[url('молоко')] = () => new Promise(() => {});
  act(() => void client.refetchQueries({ queryKey: queryKeys.search() }));
  await settle();
  expect(result.current).toEqual({ status: 'ready', cards: [milk] });
});

it('keeps the cards of an import line when a refresh answers 500', async () => {
  answers[url('молоко')] = () => Response.json([milk]);
  const part = { text: 'молоко', whole: 'молоко', name: 'молоко' };
  const { result } = renderHook(() => usePartSearch(part, true), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  const { cards } = result.current;
  expect(cards.length).toBeGreaterThan(0);

  answers[url('молоко')] = down;
  await act(() => client.invalidateQueries());
  await settle();
  expect(result.current).toEqual({ status: 'ready', cards });
});

it('never gives the kept cards to another term', async () => {
  answers[url('молоко')] = () => Response.json([milk]);
  const seen: { term: string; status: string; cards: unknown[] }[] = [];
  const { result, rerender } = renderHook(
    ({ term }) => {
      const search = useCardSearch(term);
      seen.push({ term, status: search.status, cards: search.cards });
      return search;
    },
    { wrapper, initialProps: { term: 'молоко' } }
  );
  await waitFor(() => expect(result.current.status).toBe('ready'));
  answers[url('молоко')] = down;
  await refresh();
  await settle();

  answers[url('хлеб')] = down;
  rerender({ term: 'хлеб' });
  await waitFor(() => expect(result.current.status).toBe('failed'));
  const other = seen.filter(({ term }) => term === 'хлеб');
  expect(other.map(({ status }) => status)).toContain('searching');
  expect(other.every(({ cards }) => cards.length === 0)).toBe(true);
});

it('does not take an empty answer for "nothing found" after a product was created', async () => {
  answers[url('тархун')] = () => Response.json([]);
  const { result } = renderHook(() => useCardSearch('тархун'), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  answers[url('тархун')] = down;
  await refresh();
  await settle();
  expect(result.current.status).toBe('failed');
});

const partOf = (text: string) => ({ text, whole: text, name: text });

describe.each([
  ['the ordinary search', (term: string) => useCardSearch(term)],
  ['the search of an import line', (term: string) => usePartSearch(partOf(term), true)],
])('%s: "nothing found" outdated while another term was typed', (_name, useSearch) => {
  /** The first term has found nothing; then the second is typed, whose answer does not come. */
  async function typeAnother() {
    answers[url('тархун')] = () => Response.json([]);
    answers[url('хлеб')] = () => new Promise(() => {});
    const seen: { term: string; status: string }[] = [];
    const view = renderHook(
      ({ term }) => {
        const search = useSearch(term);
        seen.push({ term, status: search.status });
        return search;
      },
      { wrapper, initialProps: { term: 'тархун' } }
    );
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
    view.rerender({ term: 'хлеб' });
    return { ...view, seen };
  }
  // Only the answer of the first term: a mark on the term shown now would hide a mark that was missed.
  const outdate = () =>
    act(() => client.invalidateQueries({ predicate: ({ state }) => state.data !== undefined }));
  const asked = (term: string) =>
    vi.mocked(fetch).mock.calls.filter(([address]) => address === url(term)).length;

  it.each([
    ['pending', () => new Promise<Response>(() => {}), 'searching'],
    ['failed', down, 'failed'],
  ])('a return with the answer %s', async (_answer, next, status) => {
    const { result, rerender, seen } = await typeAnother();
    await waitFor(() => expect(asked('хлеб')).toBe(1));
    await outdate();
    answers[url('тархун')] = next;
    seen.length = 0;
    rerender({ term: 'тархун' });
    await waitFor(() => expect(asked('тархун')).toBe(2));
    await settle();
    expect(seen.map((one) => one.status)).not.toContain('ready');
    expect(result.current.status).toBe(status);
  });

  it.each([
    ['pending', () => new Promise<Response>(() => {}), 'searching'],
    ['failed', down, 'failed'],
  ])('a return before the pause of typing ends, the answer %s', async (_answer, next, status) => {
    const { result, rerender, seen } = await typeAnother();
    await outdate();
    await settle();
    answers[url('тархун')] = next;
    seen.length = 0;
    rerender({ term: 'тархун' });
    await waitFor(() => expect(asked('тархун')).toBe(2));
    await settle();
    expect(asked('хлеб')).toBe(0);
    expect(seen.map((one) => one.status)).not.toContain('ready');
    expect(result.current.status).toBe(status);
  });
});
