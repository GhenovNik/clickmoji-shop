import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
