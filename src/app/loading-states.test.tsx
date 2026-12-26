import '@testing-library/jest-dom/vitest';
import { Suspense, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { useImportListText } from '@/hooks/useListMutations';
import { queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';
import { renderWithIntl } from '@/test/intl';
import ProductsPage from '@/app/categories/[categoryId]/products/page';
import CategoriesPage from '@/app/categories/page';
import FavoritesPage from '@/app/categories/favorites/page';
import HistoryPage from '@/app/history/page';
import ListPage from '@/app/lists/[listId]/page';
import ListsPage from '@/app/lists/page';
import FavoritesSection from '@/components/FavoritesSection';
import ProductSearch from '@/components/ProductSearch';

// An empty screen is a statement about the data, so it needs a successful answer that is still
// current (AGE-2106). The same questions for every shopper screen.

const auth = vi.hoisted(() => ({
  data: undefined as { user: { id: string } } | null | undefined,
  status: 'loading' as 'loading' | 'authenticated' | 'unauthenticated',
}));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const noParams = vi.hoisted(() => new URLSearchParams());
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useParams: () => ({ categoryId: 'dairy' }),
  useSearchParams: () => noParams,
}));
vi.mock('next-auth/react', () => ({ useSession: () => auth }));

const category = {
  id: 'dairy',
  name: 'Молочное',
  nameEn: 'Dairy',
  emoji: '🥛',
  isCustom: false,
  imageUrl: null,
  order: 1,
};
const milk = {
  id: 'milk',
  name: 'Молоко',
  nameEn: 'Milk',
  isCustom: false,
  imageUrl: null,
  variants: [],
  category,
};
const params = Object.assign(Promise.resolve({ listId: 'list-1' }), {
  status: 'fulfilled' as const,
  value: { listId: 'list-1' },
});

type Screen = {
  name: string;
  ui: ReactElement;
  url: string;
  key: readonly unknown[];
  /** An answer without rows, one with a row, and what the row looks like. */
  empty: unknown;
  filled: unknown;
  row: string;
  emptyText: string | RegExp;
  needsSession: boolean;
};

const screens: Screen[] = [
  {
    name: 'history',
    ui: <HistoryPage />,
    url: '/api/history',
    key: queryKeys.history(),
    empty: [],
    filled: [{ id: 'h', listName: 'Дом', completedAt: '2026-10-01T10:00:00.000Z', items: [] }],
    row: 'Дом',
    emptyText: 'История покупок пуста',
    needsSession: true,
  },
  {
    name: 'list',
    ui: <ListPage params={params} />,
    url: '/api/lists/list-1',
    key: queryKeys.list('list-1'),
    empty: { id: 'list-1', name: 'Ужин', items: [] },
    filled: {
      id: 'list-1',
      name: 'Ужин',
      items: [{ id: 'i', isPurchased: false, note: null, variant: null, product: milk }],
    },
    row: 'Молоко',
    emptyText: /Ужин.* пуст$|^Список.* пуст$/,
    needsSession: true,
  },
  {
    name: 'favourites page',
    ui: <FavoritesPage />,
    url: '/api/favorites',
    key: queryKeys.favorites(),
    empty: [],
    filled: [{ id: 'f', productId: 'milk', product: milk, variant: null, usageCount: 0 }],
    row: 'Молоко',
    emptyText: 'У вас пока нет избранных товаров',
    needsSession: true,
  },
  {
    name: 'products',
    ui: <ProductsPage />,
    url: '/api/products?categoryId=dairy',
    key: queryKeys.categoryProductsIn('dairy', 'ru'),
    empty: [],
    filled: [milk],
    row: 'Молоко',
    emptyText: 'В этой категории пока нет товаров',
    needsSession: false,
  },
];

let answers: Record<string, () => Response | Promise<Response>>;
let asked: string[];
const never = () => new Promise<Response>(() => {});
const failed = () => new Response(null, { status: 500 });
const lists = [{ id: 'list-1', name: 'Ужин', isActive: true, _count: { items: 0 } }];

function client() {
  return new QueryClient({
    defaultOptions: { queries: { staleTime: 5 * 60 * 1000, retry: false } },
  });
}

function show(ui: ReactElement, queryClient = client()) {
  const wrap = (child: ReactElement) => (
    <QueryClientProvider client={queryClient}>
      <Suspense fallback={null}>{child}</Suspense>
    </QueryClientProvider>
  );
  const view = renderWithIntl(wrap(ui));
  return { ...view, queryClient, again: (next = ui) => view.rerender(wrap(next)) };
}

const signIn = () => {
  auth.data = { user: { id: 'u' } };
  auth.status = 'authenticated';
};
const alertText = () => screen.queryByRole('alert')?.textContent ?? '';
const LOADING = /Загрузка/;
const FAILED = 'Не удалось загрузить данные';
const RETRY = 'Попробовать ещё раз';

beforeEach(() => {
  signIn();
  asked = [];
  answers = {
    '/api/lists': () => Response.json(lists),
    '/api/favorites': () => Response.json([]),
    '/api/categories': () => Response.json([category]),
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const key = init?.method && init.method !== 'GET' ? `${init.method} ${url}` : url;
      asked.push(key);
      if (!answers[key]) throw new Error(`unexpected request ${key}`);
      return answers[key]();
    })
  );
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(screens)('$name', (page) => {
  const { ui, url, key, empty, filled, row, emptyText } = page;

  it('waits for the first answer with "loading"', () => {
    answers[url] = never;
    show(ui);
    expect(screen.queryByText(emptyText)).toBeNull();
    expect(screen.getAllByText(LOADING)[0]).toBeVisible();
  });

  it.runIf(page.needsSession)('waits for the session with "loading", without a request', () => {
    auth.data = undefined;
    auth.status = 'loading';
    show(ui);
    expect(screen.queryByText(emptyText)).toBeNull();
    expect(screen.getAllByText(LOADING)[0]).toBeVisible();
    expect(asked).not.toContain(url);
  });

  it('says that loading failed, and the retry works', async () => {
    answers[url] = failed;
    show(ui);
    await waitFor(() => expect(asked).toContain(url));
    await waitFor(() => expect(alertText()).toContain(FAILED));
    expect(screen.queryByText(emptyText)).toBeNull();

    answers[url] = () => Response.json(filled);
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect((await screen.findAllByText(row))[0]).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that loading failed when there is no network', async () => {
    onlineManager.setOnline(false);
    answers[url] = () => Response.json(filled);
    show(ui);
    await waitFor(() => expect(alertText()).toContain(FAILED));
    expect(screen.queryByText(emptyText)).toBeNull();
  });

  it('says empty after a successful empty answer, and a background refresh does not flicker', async () => {
    answers[url] = () => Response.json(empty);
    const { queryClient } = show(ui);
    expect(await screen.findByText(emptyText)).toBeVisible();

    answers[url] = never;
    const before = asked.filter((one) => one === url).length;
    act(() => void queryClient.refetchQueries({ queryKey: key }));
    await waitFor(() => expect(asked.filter((one) => one === url)).toHaveLength(before + 1));
    expect(screen.getByText(emptyText)).toBeVisible();
  });

  it('keeps a really empty screen when only its background refresh fails', async () => {
    answers[url] = () => Response.json(empty);
    const { queryClient } = show(ui);
    await screen.findByText(emptyText);
    answers[url] = failed;
    await act(() => queryClient.refetchQueries({ queryKey: key }));
    expect(screen.getByText(emptyText)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows loading, not a cached empty answer that is known to be outdated', async () => {
    const queryClient = client();
    queryClient.setQueryData(key, empty);
    await queryClient.invalidateQueries({ queryKey: key });
    let answer!: (response: Response) => void;
    answers[url] = () => new Promise((resolve) => (answer = resolve));
    show(ui, queryClient);
    await waitFor(() => expect(asked).toContain(url));
    expect(screen.queryByText(emptyText)).toBeNull();
    expect(screen.getAllByText(LOADING)[0]).toBeVisible();

    await act(async () => answer(Response.json(filled)));
    expect((await screen.findAllByText(row))[0]).toBeVisible();
  });

  it('does not call an outdated empty answer empty when its refresh fails', async () => {
    const queryClient = client();
    queryClient.setQueryData(key, empty);
    await queryClient.invalidateQueries({ queryKey: key });
    answers[url] = failed;
    show(ui, queryClient);
    await waitFor(() => expect(alertText()).toContain(FAILED));
    expect(screen.queryByText(emptyText)).toBeNull();
  });

  it('takes an open "empty" back when the data was changed elsewhere, until the new answer', async () => {
    answers[url] = () => Response.json(empty);
    const { queryClient } = show(ui);
    await screen.findByText(emptyText);
    let answer!: (response: Response) => void;
    answers[url] = () => new Promise((resolve) => (answer = resolve));
    act(() => refreshQueryCache(queryClient, [key]));
    await waitFor(() => expect(screen.queryByText(emptyText)).toBeNull());
    expect(screen.getAllByText(LOADING)[0]).toBeVisible();

    await act(async () => answer(Response.json(filled)));
    expect((await screen.findAllByText(row))[0]).toBeVisible();
  });

  it('says that loading failed when the refresh of such an open "empty" fails', async () => {
    answers[url] = () => Response.json(empty);
    const { queryClient } = show(ui);
    await screen.findByText(emptyText);
    answers[url] = failed;
    act(() => refreshQueryCache(queryClient, [key]));
    await waitFor(() => expect(alertText()).toContain(FAILED));
    expect(screen.queryByText(emptyText)).toBeNull();

    answers[url] = () => Response.json(filled);
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect((await screen.findAllByText(row))[0]).toBeVisible();
  });

  it('keeps the earlier rows when a refresh fails', async () => {
    answers[url] = () => Response.json(filled);
    const { queryClient } = show(ui);
    await screen.findAllByText(row);
    answers[url] = failed;
    await act(() => queryClient.invalidateQueries({ queryKey: key }));
    expect(screen.getAllByText(row)[0]).toBeVisible();
    expect(screen.queryByText(emptyText)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the list after products were added', () => {
  it('opens with loading, not as empty, when the empty list was seen before', async () => {
    answers['/api/lists/list-1'] = () => Response.json(screens[1].empty);
    const { again } = show(<ListPage params={params} />);
    expect(await screen.findByText(/пуст$/)).toBeVisible();

    answers['/api/products?categoryId=dairy'] = () => Response.json([milk]);
    answers['POST /api/lists/list-1/items'] = () => Response.json({ createdItems: [] });
    again(<ProductsPage />);
    fireEvent.click(await screen.findByTestId('product-card'));
    let answer!: (response: Response) => void;
    answers['/api/lists/list-1'] = () => new Promise((resolve) => (answer = resolve));
    fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/lists/list-1'));

    again(<ListPage params={params} />);
    expect(screen.queryByText(/пуст$/)).toBeNull();
    expect(screen.getByText(LOADING)).toBeVisible();
    await waitFor(() => expect(answer).toBeDefined());
    await act(async () => answer(Response.json(screens[1].filled)));
    expect(await screen.findByText('Молоко')).toBeVisible();
  });

  it('does not flicker after the last item is removed', async () => {
    answers['/api/lists/list-1'] = () => Response.json(screens[1].filled);
    show(<ListPage params={params} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить товар: Молоко' }));
    answers['DELETE /api/lists/list-1/items/i'] = () => Response.json({});
    answers['/api/lists/list-1'] = never;
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }));

    await waitFor(() => expect(asked.filter((url) => url === '/api/lists/list-1')).toHaveLength(2));
    expect(screen.getByText(/пуст$/)).toBeVisible();
    expect(screen.queryByText(LOADING)).toBeNull();
  });
});

describe('the list with rows after products were added elsewhere', () => {
  const url = '/api/lists/list-1';
  const bread = { ...milk, id: 'bread', name: 'Хлеб', nameEn: 'Bread' };
  const row = (id: string, product = milk) => ({
    id,
    isPurchased: false,
    note: null,
    variant: null,
    product,
  });
  const before = { id: 'list-1', name: 'Ужин', items: [row('i')] };
  const after = { ...before, items: [row('i'), row('j', bread)] };
  const LEFT_BEFORE = 'Осталось: 1';
  const LEFT_AFTER = 'Осталось: 2';

  /** Opens the list, adds bread on the category page and returns; `next` answers the return. */
  async function addAndReturn(
    next: () => Response | Promise<Response>,
    { onLeave, queryClient }: { onLeave?: () => void; queryClient?: QueryClient } = {}
  ) {
    router.push.mockClear();
    answers[url] = () => Response.json(before);
    const view = show(<ListPage params={params} />, queryClient);
    expect(await screen.findByText('Молоко')).toBeVisible();
    expect(screen.getByText(LEFT_BEFORE)).toBeVisible();

    answers['/api/products?categoryId=dairy'] = () => Response.json([bread]);
    answers['POST /api/lists/list-1/items'] = () => Response.json({ createdItems: [] });
    view.again(<ProductsPage />);
    fireEvent.click(await screen.findByTestId('product-card'));
    answers[url] = next;
    fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/lists/list-1'));
    onLeave?.();
    view.again(<ListPage params={params} />);
    return view;
  }

  const expectOldRows = () => {
    expect(screen.getByText('Молоко')).toBeVisible();
    expect(screen.getByText(LEFT_BEFORE)).toBeVisible();
    expect(screen.queryByText(LOADING)).toBeNull();
  };

  it('opens with loading and not with the old rows and the old counter', async () => {
    let answer!: (response: Response) => void;
    await addAndReturn(() => new Promise((resolve) => (answer = resolve)));
    expect(screen.queryByText('Молоко')).toBeNull();
    expect(screen.queryByText(LEFT_BEFORE)).toBeNull();
    expect(screen.getByText(LOADING)).toBeVisible();

    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.getByText(LOADING)).toBeVisible();
    await act(async () => answer(Response.json(after)));
    expect(await screen.findByText('Хлеб')).toBeVisible();
    expect(screen.getByText(LEFT_AFTER)).toBeVisible();
  });

  it('shows the old rows again when the answer fails, and keeps them while it is read anew', async () => {
    const { queryClient } = await addAndReturn(failed);
    expect(await screen.findByText('Молоко')).toBeVisible();
    expectOldRows();

    answers[url] = never;
    const count = asked.filter((one) => one === url).length;
    act(() => void queryClient.refetchQueries({ queryKey: queryKeys.list('list-1') }));
    await waitFor(() => expect(asked.filter((one) => one === url)).toHaveLength(count + 1));
    expectOldRows();
  });

  it('does not keep a person waiting for the repeated request after a failed answer', async () => {
    const queryClient = client();
    queryClient.setDefaultOptions({ queries: { staleTime: 5 * 60 * 1000, retry: 1 } });
    await addAndReturn(failed, { queryClient });
    // The repeat comes a second later; the rows are there before it.
    await waitFor(expectOldRows, { timeout: 500 });
    expect(queryClient.isFetching({ queryKey: queryKeys.list('list-1') })).toBe(1);
  });

  it('shows the old rows without a network', async () => {
    await addAndReturn(() => Response.json(after), {
      onLeave: () => onlineManager.setOnline(false),
    });
    expectOldRows();

    await act(async () => onlineManager.setOnline(true));
    expect(await screen.findByText('Хлеб')).toBeVisible();
  });

  it('keeps the rows during an add on the page itself and an ordinary refresh', async () => {
    answers[url] = () => Response.json(before);
    const { queryClient } = show(<ListPage params={params} />);
    await screen.findByText('Молоко');

    let answer!: (response: Response) => void;
    answers[url] = () => new Promise((resolve) => (answer = resolve));
    // What useAddCardToList of the search on this page does after a confirmed write.
    act(() => refreshQueryCache(queryClient, [queryKeys.list('list-1')]));
    await waitFor(() => expect(asked.filter((one) => one === url)).toHaveLength(2));
    expectOldRows();
    await act(async () => answer(Response.json(after)));
    expect(await screen.findByText('Хлеб')).toBeVisible();

    answers[url] = never;
    act(() => void queryClient.refetchQueries({ queryKey: queryKeys.list('list-1') }));
    await waitFor(() => expect(asked.filter((one) => one === url)).toHaveLength(3));
    expect(screen.getByText('Хлеб')).toBeVisible();
    expect(screen.queryByText(LOADING)).toBeNull();
  });

  it('opens at once with rows that nobody has changed', async () => {
    const queryClient = client();
    queryClient.setQueryData(queryKeys.list('list-1'), before, { updatedAt: 1 });
    answers[url] = never;
    show(<ListPage params={params} />, queryClient);
    await waitFor(() => expect(asked).toContain(url));
    expectOldRows();
  });
});

// The real mutation of the import window, which refreshes the cache by itself.
function ImportButton() {
  const { mutate } = useImportListText();
  return (
    <button onClick={() => mutate({ listId: 'list-1', requestId: 'r', text: 'молоко' })}>
      import
    </button>
  );
}

describe('an open empty list after a successful import', () => {
  const url = '/api/lists/list-1';

  async function importIntoEmptyList(next: () => Response | Promise<Response>) {
    answers[url] = () => Response.json(screens[1].empty);
    answers['POST /api/lists/import-text'] = () =>
      Response.json({ results: { added: [], created: [], unresolved: [] } });
    show(
      <>
        <ListPage params={params} />
        <ImportButton />
      </>
    );
    await screen.findByText(/пуст$/);
    answers[url] = next;
    fireEvent.click(screen.getByRole('button', { name: 'import' }));
  }

  it('says loading until the new answer', async () => {
    let answer!: (response: Response) => void;
    await importIntoEmptyList(() => new Promise((resolve) => (answer = resolve)));
    await waitFor(() => expect(screen.queryByText(/пуст$/)).toBeNull());
    expect(screen.getByText(LOADING)).toBeVisible();
    await act(async () => answer(Response.json(screens[1].filled)));
    expect(await screen.findByText('Молоко')).toBeVisible();
  });

  it('says that loading failed when the refresh fails, and the retry works', async () => {
    await importIntoEmptyList(failed);
    await waitFor(() => expect(alertText()).toContain(FAILED));
    expect(screen.queryByText(/пуст$/)).toBeNull();
    answers[url] = () => Response.json(screens[1].filled);
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect(await screen.findByText('Молоко')).toBeVisible();
  });
});

describe('the own write that empties a screen', () => {
  const EMPTY_LIST = /пуст$/;

  /** Fails on "loading" or an error at any moment, not only at the end. */
  function watchForFlicker() {
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      const text = document.body.textContent ?? '';
      if (LOADING.test(text) || text.includes(FAILED)) seen.push(text);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return { seen, stop: () => observer.disconnect() };
  }

  it.each([
    ['succeeds', () => Response.json(screens[1].empty)],
    ['fails', failed],
  ])('clearing the list does not flicker when its refresh %s', async (_name, next) => {
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('alert', vi.fn());
    answers['/api/lists/list-1'] = () => Response.json(screens[1].filled);
    // As every real request, it takes longer than one render.
    answers['DELETE /api/lists/list-1/items/i'] = () =>
      new Promise((resolve) => setTimeout(() => resolve(Response.json({})), 10));
    show(<ListPage params={params} />);
    const clear = await screen.findByRole('button', { name: 'Очистить всё' });
    const watch = watchForFlicker();
    answers['/api/lists/list-1'] = next;
    fireEvent.click(clear);
    expect(await screen.findByText(EMPTY_LIST)).toBeVisible();
    await waitFor(() => expect(asked.filter((url) => url === '/api/lists/list-1')).toHaveLength(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    watch.stop();
    expect(watch.seen).toEqual([]);
    expect(screen.getByText(EMPTY_LIST)).toBeVisible();
  });

  it('removing the last favourite does not flicker when its refresh fails', async () => {
    answers['/api/favorites'] = () => Response.json(screens[2].filled);
    answers['DELETE /api/favorites?productId=milk'] = () => Response.json({});
    show(<FavoritesPage />);
    const remove = await screen.findByTitle('Убрать из избранного');
    const watch = watchForFlicker();
    answers['/api/favorites'] = failed;
    fireEvent.click(remove);
    await waitFor(() => expect(asked.filter((url) => url === '/api/favorites')).toHaveLength(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    watch.stop();
    expect(watch.seen).toEqual([]);
    expect(screen.getByText('У вас пока нет избранных товаров')).toBeVisible();
  });
});

describe('the last favourite', () => {
  it.each([
    ['page', <FavoritesPage key="p" />, 'У вас пока нет избранных товаров'],
    ['section', <FavoritesSection key="s" />, 'Избранные товары появятся здесь'],
  ])('leaves the %s empty without a flicker', async (_name, ui, emptyText) => {
    answers['/api/favorites'] = () => Response.json(screens[2].filled);
    answers['DELETE /api/favorites?productId=milk'] = () => Response.json({});
    show(ui);
    const remove = await screen.findByTitle('Убрать из избранного');
    answers['/api/favorites'] = never;
    fireEvent.click(remove);
    await waitFor(() => expect(asked.filter((url) => url === '/api/favorites')).toHaveLength(2));
    expect(screen.getByText(emptyText)).toBeVisible();
    expect(screen.queryByText(/Загрузка/)).toBeNull();
  });
});

describe('the favourites section', () => {
  const EMPTY = 'Избранные товары появятся здесь';

  it('says that loading failed, and the retry works', async () => {
    answers['/api/favorites'] = failed;
    show(<FavoritesSection />);
    await waitFor(() => expect(screen.queryByText('Загрузка избранного...')).toBeNull());
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(alertText()).toContain(FAILED);
    answers['/api/favorites'] = () => Response.json(screens[2].filled);
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect(await screen.findByTitle('Молоко')).toBeVisible();
  });

  it('shows loading for an outdated empty answer', async () => {
    const queryClient = client();
    queryClient.setQueryData(queryKeys.favorites(), []);
    await queryClient.invalidateQueries({ queryKey: queryKeys.favorites() });
    answers['/api/favorites'] = never;
    show(<FavoritesSection />, queryClient);
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.getByText('Загрузка избранного...')).toBeVisible();
  });
});

describe('screens without an empty text', () => {
  it('my lists: a failed request is an error with a retry, not a screen without lists', async () => {
    answers['/api/lists'] = failed;
    show(<ListsPage />);
    expect(await screen.findByText(FAILED)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Новый список/ })).toBeNull();
    answers['/api/lists'] = () => Response.json(lists);
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect(await screen.findByRole('heading', { name: 'Ужин' })).toBeVisible();
  });

  it('my lists: says loading while the session or the answer is pending', () => {
    answers['/api/lists'] = never;
    show(<ListsPage />);
    expect(screen.getByRole('status')).toHaveTextContent(LOADING);
  });

  it('categories: a failed request is an error with a retry, not an empty grid', async () => {
    answers['/api/categories'] = failed;
    show(<CategoriesPage />);
    expect(await screen.findByText(FAILED)).toBeVisible();
    answers['/api/categories'] = () => Response.json([category]);
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect(await screen.findByText('Молочное')).toBeVisible();
  });

  it('products: an empty or failed category does not say "loading" for ever', async () => {
    answers['/api/products?categoryId=dairy'] = failed;
    show(<ProductsPage />);
    await screen.findByText(FAILED);
    expect(screen.queryByText(LOADING)).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Молочное' })).toBeVisible();
  });
});

describe('the search', () => {
  const NOTHING = 'Ничего не найдено';
  const url = `/api/search?q=${encodeURIComponent('тархун')}&locale=ru`;
  const type = () =>
    fireEvent.change(screen.getByPlaceholderText('Поиск товаров...'), {
      target: { value: 'тархун' },
    });

  it('does not say "nothing found" from an outdated empty answer', async () => {
    const queryClient = client();
    const key = queryKeys.searchQuery('тархун', 'ru');
    queryClient.setQueryData(key, []);
    await queryClient.invalidateQueries({ queryKey: queryKeys.search() });
    answers[url] = never;
    show(<ProductSearch />, queryClient);
    type();
    await waitFor(() => expect(asked).toContain(url));
    expect(screen.queryByText(NOTHING)).toBeNull();
    expect(screen.getByText('Поиск...')).toBeVisible();
  });

  it('says "nothing found" after a successful empty answer', async () => {
    answers[url] = () => Response.json([]);
    show(<ProductSearch />);
    type();
    expect(await screen.findByText(NOTHING)).toBeVisible();
  });

  it('says that the search failed', async () => {
    answers[url] = failed;
    show(<ProductSearch />);
    type();
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось проверить');
    expect(screen.queryByText(NOTHING)).toBeNull();
  });
});
