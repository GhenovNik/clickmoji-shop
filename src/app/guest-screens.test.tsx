import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Suspense, type ReactElement } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { messages } from '@/i18n/messages';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import { queryKeys } from '@/lib/query-keys';
import { FamilySwitchProvider } from '@/providers/FamilySwitch';
import { renderWithIntl } from '@/test/intl';

// What the screens show and ask for by the state of the person (AGE-2113, FR-8 to FR-10): the real
// pages over a recorded network.

const nav = vi.hoisted(() => ({ push: vi.fn(), search: new URLSearchParams() }));
const auth = vi.hoisted(() => ({
  session: { data: undefined, status: 'loading' } as { data: unknown; status: string },
}));
vi.mock('next/navigation', () => {
  const router = { push: nav.push, replace: vi.fn(), refresh: vi.fn() };
  return {
    useRouter: () => router,
    usePathname: () => window.location.pathname,
    useSearchParams: () => nav.search,
    useParams: () => ({ categoryId: 'c1' }),
  };
});
vi.mock('next-auth/react', () => ({ useSession: () => auth.session }));

const { default: ListsPage } = await import('./lists/page');
const { default: ListPage } = await import('./lists/[listId]/page');
const { default: HistoryPage } = await import('./history/page');
const { default: FavoritesPage } = await import('./categories/favorites/page');
const { default: ProductsPage } = await import('./categories/[categoryId]/products/page');
const { default: ProductSearch } = await import('@/components/ProductSearch');

const text = messages.ru;
const offer = text.guest.offer;
type State = 'loading' | 'visitor' | 'guest' | 'account';
const SESSIONS: Record<State, { data: unknown; status: string }> = {
  loading: { data: undefined, status: 'loading' },
  visitor: { data: null, status: 'unauthenticated' },
  guest: { data: { user: { id: 'u1', isGuest: true } }, status: 'authenticated' },
  account: { data: { user: { id: 'u1', isGuest: false } }, status: 'authenticated' },
};

const category = { id: 'c1', name: 'Молочное', nameEn: 'Dairy', emoji: '🥛', isCustom: false };
const milk = {
  id: 'milk',
  isGlobal: true,
  name: 'Молоко',
  nameEn: 'Milk',
  isCustom: false,
  imageUrl: null,
  variants: [{ id: 'oat', name: 'Овсяное', nameEn: 'Oat' }],
  category,
};
const server = {
  items: [] as object[],
  requests: [] as string[],
  completeStatus: 200,
};
const summary = { id: 'l1', name: 'Основной', isActive: true, createdAt: '', _count: { items: 1 } };

function answer(url: string, method: string): unknown {
  const { pathname } = new URL(url, 'http://localhost');
  if (pathname === '/api/lists') return [summary];
  if (pathname === '/api/lists/l1') return { id: 'l1', name: 'Основной', items: server.items };
  if (pathname === '/api/products') return [milk];
  if (pathname === '/api/categories') return [category];
  if (pathname === '/api/search') return [];
  if (pathname === '/api/favorites') return [];
  if (pathname === '/api/history' && method === 'GET') return [];
  if (pathname === '/api/history') {
    if (server.completeStatus === 200) server.items = [];
    return { id: 'h1' };
  }
  throw new Error(`Unexpected request: ${method} ${url}`);
}

const CLOSED = /^(GET|POST|DELETE) \/api\/favorites|^GET \/api\/history|^POST \/api\/lists$/;
const closedRequests = () => server.requests.filter((request) => CLOSED.test(request));

let client: QueryClient;
function show(page: ReactElement, state: State, { path = '/', family = false } = {}) {
  auth.session = SESSIONS[state];
  window.history.replaceState({}, '', path);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  purchaseIntentStore(client).observeSession('authenticated', 'u1');
  const tree = () => (
    <QueryClientProvider client={client}>
      <FamilySwitchProvider enabled={family}>
        <Suspense fallback={null}>{page}</Suspense>
      </FamilySwitchProvider>
    </QueryClientProvider>
  );
  return renderWithIntl(tree());
}

const register = (path: string) => `/register?callbackUrl=${encodeURIComponent(path)}`;
const offerWindow = () => screen.getByRole('dialog', { name: offer.title });
const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));

beforeEach(() => {
  server.items = [];
  server.requests = [];
  server.completeStatus = 200;
  nav.push.mockReset();
  nav.search = new URLSearchParams();
  window.sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      server.requests.push(`${method} ${url}`);
      const body = answer(url, method);
      const failed = url === '/api/history' && method === 'POST' && server.completeStatus !== 200;
      return Response.json(body, { status: failed ? server.completeStatus : 200 });
    })
  );
});
afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
});

describe('closed pages', () => {
  const PAGES = [
    ['/history', <HistoryPage key="h" />, offer.reasons.history],
    ['/categories/favorites', <FavoritesPage key="f" />, offer.reasons.favorites],
  ] as const;

  it.each(PAGES)(
    '%s shows a guest the offer in place and asks for nothing',
    async (path, page, reason) => {
      show(page, 'guest', { path });
      expect(screen.getByRole('heading', { name: offer.title })).toBeVisible();
      expect(screen.getByText(`${offer.benefits} ${reason}`)).toBeVisible();
      expect(screen.getByRole('link', { name: offer.create })).toHaveAttribute(
        'href',
        register(path)
      );
      expect(screen.queryByRole('dialog')).toBeNull();
      await settle();
      expect(closedRequests()).toEqual([]);
    }
  );

  it.each(PAGES)(
    '%s shows no offer and asks for nothing while the session loads',
    async (path, page) => {
      show(page, 'loading', { path });
      await settle();
      expect(screen.queryByText(offer.title)).toBeNull();
      expect(server.requests).toEqual([]);
    }
  );

  it.each(PAGES)('%s reads the data of an account', async (path, page) => {
    show(page, 'account', { path });
    await waitFor(() => expect(closedRequests()).toHaveLength(1));
    expect(screen.queryByText(offer.title)).toBeNull();
  });

  it('mentions the family only while its switch is on', () => {
    show(<HistoryPage />, 'guest', { family: true });
    expect(screen.getByText(`${offer.benefitsWithFamily} ${offer.reasons.history}`)).toBeVisible();
  });
});

describe('the tile of a new list', () => {
  const tile = () =>
    screen.findByRole('button', { name: new RegExp(text.lists.listsPage.newList) });

  it('opens only the offer for a guest, and gives the focus back', async () => {
    show(<ListsPage />, 'guest', { path: '/lists' });
    const button = await tile();
    fireEvent.click(button);
    const dialog = offerWindow();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(within(dialog).getByRole('link')).toHaveAttribute('href', register('/lists'));
    fireEvent.click(within(dialog).getByRole('button', { name: text.common.close }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button).toHaveFocus();
    expect(closedRequests()).toEqual([]);
  });

  it('opens the form for an account', async () => {
    show(<ListsPage />, 'account', { path: '/lists' });
    fireEvent.click(await tile());
    expect(within(screen.getByRole('dialog')).getByRole('textbox')).toBeVisible();
    expect(screen.queryByText(offer.title)).toBeNull();
  });
});

describe('the products of a category', () => {
  const star = { name: text.catalog.shared.addFavorite };
  const chip = () => screen.findByRole('button', { name: /вариант/i });
  const PATH = '/categories/c1/products?listId=l1';

  it('answers the star of a guest with the offer, and keeps the marked products', async () => {
    show(<ProductsPage />, 'guest', { path: PATH });
    fireEvent.click(await screen.findByTestId('product-card'));
    const button = screen.getByRole('button', star);
    fireEvent.click(button);
    const link = within(offerWindow()).getByRole('link');
    expect(link).toHaveAttribute('href', register(PATH));
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    expect(window.sessionStorage.getItem('product-selection:c1')).toBe(
      JSON.stringify({ products: ['milk'], variants: {} })
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button).toHaveFocus();
    expect(
      screen.queryByRole('button', { name: new RegExp(text.catalog.products.addOwn) })
    ).toBeNull();
    expect(closedRequests()).toEqual([]);
  });

  it('changes the menu of variants for the offer, one window at a time', async () => {
    show(<ProductsPage />, 'guest', { path: PATH });
    const button = await chip();
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', star));
    expect(screen.getAllByRole('dialog')).toEqual([offerWindow()]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button).toHaveFocus();
    expect(closedRequests()).toEqual([]);
  });

  it('stars for an account', async () => {
    show(<ProductsPage />, 'account', { path: PATH });
    await screen.findByTestId('product-card');
    fireEvent.click(screen.getByRole('button', star));
    await waitFor(() => expect(server.requests).toContain('POST /api/favorites'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      screen.getByRole('button', { name: new RegExp(text.catalog.products.addOwn) })
    ).toBeVisible();
  });

  it.each(['visitor', 'loading'] as const)('shows no star and no creation: %s', async (state) => {
    show(<ProductsPage />, state, { path: PATH });
    if (state === 'visitor') await screen.findByTestId('product-card');
    else await settle();
    expect(screen.queryByRole('button', star)).toBeNull();
    expect(
      screen.queryByRole('button', { name: new RegExp(text.catalog.products.addOwn) })
    ).toBeNull();
    expect(closedRequests()).toEqual([]);
  });
});

describe('a search that finds nothing', () => {
  const create = { name: text.catalog.search.createWithAi };
  const type = () =>
    fireEvent.change(screen.getByPlaceholderText(text.catalog.search.placeholder), {
      target: { value: 'драконий фрукт' },
    });

  it('offers an account to a guest instead of a creation', async () => {
    show(<ProductSearch />, 'guest', { path: '/categories' });
    type();
    expect(await screen.findByText(text.guest.search.ownProducts)).toBeVisible();
    expect(screen.queryByRole('button', create)).toBeNull();
    expect(screen.queryByText(new RegExp(text.catalog.search.aiHintCategory))).toBeNull();
    const button = screen.getByRole('button', { name: text.guest.search.createAccount });
    fireEvent.click(button);
    fireEvent.mouseDown(offerWindow());
    expect(within(offerWindow()).getByRole('link')).toHaveAttribute(
      'href',
      register('/categories')
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button).toHaveFocus();
  });

  it('tells a visitor only that nothing is found', async () => {
    show(<ProductSearch />, 'visitor', { path: '/categories' });
    type();
    const empty = await screen.findByText(text.catalog.search.noResults);
    expect(within(empty.parentElement!).queryByRole('button')).toBeNull();
    expect(screen.queryByText(text.guest.search.ownProducts)).toBeNull();
  });

  it('creates for an account', async () => {
    show(<ProductSearch />, 'account', { path: '/categories' });
    type();
    expect(await screen.findByRole('button', create)).toBeVisible();
    expect(screen.queryByText(text.guest.search.ownProducts)).toBeNull();
  });

  it('decides nothing while the session loads', async () => {
    show(<ProductSearch />, 'loading', { path: '/categories' });
    type();
    expect(await screen.findByText(text.catalog.search.searching)).toBeVisible();
    expect(screen.queryByRole('button', create)).toBeNull();
    expect(screen.queryByText(text.guest.search.ownProducts)).toBeNull();
  });
});

describe('a completed purchase', () => {
  const { completePurchase } = text.lists.listPage;
  const params = Promise.resolve({ listId: 'l1' });
  const bought = () => ({ id: 'i1', isPurchased: true, note: null, variant: null, product: milk });

  async function complete(state: State) {
    server.items = [bought()];
    await act(async () => {
      show(<ListPage params={params} />, state, { path: '/lists/l1' });
    });
    fireEvent.click(await screen.findByRole('button', { name: completePurchase }));
  }

  it('leaves a guest on the same emptied list, which says so', async () => {
    await complete('guest');
    const title = await screen.findByRole('heading', { name: text.guest.finished.title });
    expect(title).toHaveFocus();
    expect(screen.getByText(/Список «Основной» пуст/)).toBeVisible();
    expect(screen.getByRole('link', { name: text.lists.emptyState.addProducts })).toBeVisible();
    expect(screen.queryByRole('button', { name: text.lists.emptyState.importFromText })).toBeNull();
    await settle();
    expect(title).toBeInTheDocument();
    expect(nav.push).not.toHaveBeenCalled();
    expect(closedRequests()).toEqual([]);

    // The next purchase in the same list: the word about the last one is gone.
    server.items = [bought()];
    await act(() => client.invalidateQueries({ queryKey: queryKeys.list('l1') }));
    expect(await screen.findByRole('button', { name: completePurchase })).toBeEnabled();
    server.items = [];
    await act(() => client.invalidateQueries({ queryKey: queryKeys.list('l1') }));
    expect(await screen.findByRole('heading', { name: /«Основной» пуст/ })).toBeVisible();
    expect(screen.queryByText(text.guest.finished.title)).toBeNull();
  });

  it('opens the history for an account', async () => {
    await complete('account');
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/history'));
    expect(screen.queryByText(text.guest.finished.title)).toBeNull();
  });

  it('keeps the list of a guest when the server refuses', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    server.completeStatus = 500;
    await complete('guest');
    await waitFor(() => expect(alert).toHaveBeenCalledWith(text.lists.listItems.completeFailed));
    expect(screen.getByRole('button', { name: completePurchase })).toBeEnabled();
    expect(screen.queryByText(text.guest.finished.title)).toBeNull();
  });
});
