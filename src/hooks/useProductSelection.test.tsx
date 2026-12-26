import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { messages } from '@/i18n/messages';
import { useProductSelection, type Product } from './useProductSelection';
import { queryKeys } from '@/lib/query-keys';
import Providers from '@/components/Providers';

// AGE-1618 AC-4..AC-7: a guest's marks are saved before the trip to /login and restored
// once afterwards, only for products that are in the loaded catalogue.
// The stored payload lives under `product-selection:<categoryId>` in sessionStorage.

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => nav }));
const auth = vi.hoisted(() => ({
  data: null as { user: { id: string } } | null,
  status: 'unauthenticated' as 'authenticated' | 'unauthenticated' | 'loading',
}));
vi.mock('next-auth/react', () => ({
  SessionProvider: ({ children }: { children: ReactNode }) => children,
  useSession: () => auth,
}));

const storageKey = 'product-selection:c1';
const category = {
  id: 'c1',
  name: 'Категория',
  nameEn: 'Category',
  emoji: '🏷️',
  isCustom: false,
  imageUrl: null,
};
const p1: Product = {
  id: 'p1',
  name: 'Молоко',
  nameEn: 'Milk',
  isCustom: false,
  imageUrl: null,
  variants: [{ id: 'v1', name: 'Обезжиренное', nameEn: 'Skim' }],
  category,
};
const p2: Product = {
  id: 'p2',
  name: 'Сыр',
  nameEn: 'Cheese',
  isCustom: false,
  imageUrl: null,
  variants: [{ id: 'v2', name: 'Копчёный', nameEn: 'Smoked' }],
  category,
};
const p3: Product = {
  id: 'p3',
  name: 'Кефир',
  nameEn: 'Kefir',
  isCustom: false,
  imageUrl: null,
  variants: [{ id: 'v3', name: 'Обезжиренный', nameEn: 'Skim' }],
  category,
};

let queryClient: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;

function wrapper({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </NextIntlClientProvider>
  );
}

function mount() {
  return renderHook(() => useProductSelection('c1'), { wrapper });
}

beforeEach(() => {
  nav.push.mockReset();
  auth.data = null;
  auth.status = 'unauthenticated';
  window.sessionStorage.clear();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/products?categoryId=c1') return Response.json([p1, p2]);
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a family list that cannot be used', () => {
  it.each(['off', 'notFound', null] as const)(
    'is sent nothing, nor is a personal one: %s',
    async (refusal) => {
      auth.data = { user: { id: 'anna' } };
      auth.status = 'authenticated';
      const listId = 'supper';
      const target = { listId, membership: null, query: '', refusal, canAdd: refusal === null };
      fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/products?categoryId=c1')
          return Response.json([{ ...p1, isGlobal: true }]);
        return Response.json([]);
      });
      const { result } = renderHook(() => useProductSelection('c1', target), { wrapper });
      await waitFor(() => expect(result.current.products).toHaveLength(1));
      act(() => result.current.toggleProduct(p1));
      await act(() => result.current.addToList());
      const sent = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
      // The usable one shows that the press does reach the server.
      expect(sent.map(([url]) => url)).toEqual(
        refusal === null ? ['/api/family/lists/supper/items'] : []
      );
    }
  );
});

describe('guest selection saved before sign-in', () => {
  it('waits for identity before fetching the scoped catalog or consuming saved selection', async () => {
    auth.status = 'loading';
    const saved = JSON.stringify({ products: ['p1'], variants: { p1: 'v1' } });
    window.sessionStorage.setItem(storageKey, saved);
    const view = renderHook(() => useProductSelection('c1'), {
      wrapper: ({ children }) => wrapper({ children: <Providers>{children}</Providers> }),
    });
    expect(view.result.current.view).toBe('loading');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(storageKey)).toBe(saved);

    auth.status = 'unauthenticated';
    view.rerender();
    await waitFor(() => expect(view.result.current.selectedProducts).toEqual(new Set(['p1'])));
    expect(view.result.current.selectedVariants).toEqual({ p1: 'v1' });
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('restores the saved products and variants once, then removes the key (AC-4, INV-1)', async () => {
    const first = mount();
    await waitFor(() => expect(first.result.current.products).toHaveLength(2));

    act(() => first.result.current.toggleProduct(p1));
    act(() => first.result.current.toggleProduct(p2));
    act(() => first.result.current.selectVariant(p1, 'v1'));
    act(() => first.result.current.saveSelectionForLogin());
    first.unmount();

    const second = mount();
    await waitFor(() =>
      expect(second.result.current.selectedProducts).toEqual(new Set(['p1', 'p2']))
    );
    expect(second.result.current.selectedVariants).toEqual({ p1: 'v1' });
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    second.unmount();
  });

  it('does not select a product that is missing from the catalogue (AC-5)', async () => {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({ products: ['p1', 'p9'], variants: { p1: 'v1', p9: 'v9' } })
    );

    const view = mount();
    await waitFor(() => expect(view.result.current.selectedProducts).toEqual(new Set(['p1'])));
    expect(view.result.current.selectedVariants).toEqual({ p1: 'v1' });
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    view.unmount();
  });

  it('restores at most once: a remount after restoration starts empty (AC-6)', async () => {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({ products: ['p1'], variants: { p1: 'v1' } })
    );

    const first = mount();
    await waitFor(() => expect(first.result.current.selectedProducts).toEqual(new Set(['p1'])));
    first.unmount();

    const second = mount();
    await waitFor(() => expect(second.result.current.products).toHaveLength(2));
    expect(second.result.current.selectedProducts.size).toBe(0);
    expect(second.result.current.selectedVariants).toEqual({});
    second.unmount();
  });

  it.each([
    ['not JSON', '{oops'],
    ['an array', '[1,2,3]'],
    ['wrong product type', '{"products":"p1","variants":{}}'],
    ['wrong variant type', '{"products":["p1"],"variants":{"p1":123}}'],
    ['a foreign shape', '{"foo":"bar"}'],
  ])('ignores %s in the stored value (AC-7)', async (_label, raw) => {
    window.sessionStorage.setItem(storageKey, raw);

    const view = mount();
    await waitFor(() => expect(view.result.current.products).toHaveLength(2));
    expect(view.result.current.selectedProducts.size).toBe(0);
    expect(view.result.current.selectedVariants).toEqual({});
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    view.unmount();
  });

  it('ignores the stored value when sessionStorage throws (AC-7)', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('denied');
    });

    const view = mount();
    await waitFor(() => expect(view.result.current.products).toHaveLength(2));
    expect(view.result.current.selectedProducts.size).toBe(0);
    expect(view.result.current.selectedVariants).toEqual({});
    view.unmount();
  });

  // AGE-1618 FR-4 AC-9: a saved variant is restored only if it belongs to that product's
  // variants in the loaded catalogue; otherwise the product is picked without a variant.
  it('drops saved variants that are missing or owned by another product (AC-9)', async () => {
    fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/products?categoryId=c1') return Response.json([p1, p2, p3]);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({
        products: ['p1', 'p2', 'p3'],
        // vDeleted belongs to no product; v1 is p1's variant saved against p2; v3 is correct.
        variants: { p1: 'vDeleted', p2: 'v1', p3: 'v3' },
      })
    );

    const view = mount();
    await waitFor(() =>
      expect(view.result.current.selectedProducts).toEqual(new Set(['p1', 'p2', 'p3']))
    );
    expect(view.result.current.selectedVariants).toEqual({ p3: 'v3' });
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    view.unmount();
  });

  // AGE-1618 FR-4 INV-1 AC-10: a failed catalogue keeps the stored marks; the same mounted
  // hook restores them once when a refetch makes the load succeed, and a further refetch does
  // not pick the marks up again.
  it('restores the stored marks once on refetch after a failure, then not again (AC-10)', async () => {
    const raw = JSON.stringify({ products: ['p1', 'p2'], variants: { p1: 'v1' } });
    window.sessionStorage.setItem(storageKey, raw);
    fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });
    vi.stubGlobal('fetch', fetchMock);

    const view = mount();
    await waitFor(() => expect(view.result.current.view).toBe('failed'));
    expect(view.result.current.selectedProducts.size).toBe(0);
    expect(window.sessionStorage.getItem(storageKey)).toBe(raw);

    fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/products?categoryId=c1') return Response.json([p1, p2]);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.categoryProducts('c1') });
    });
    await waitFor(() =>
      expect(view.result.current.selectedProducts).toEqual(new Set(['p1', 'p2']))
    );
    expect(view.result.current.selectedVariants).toEqual({ p1: 'v1' });
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();

    act(() => view.result.current.toggleProduct(p1));
    expect(view.result.current.selectedProducts).toEqual(new Set(['p2']));

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.categoryProducts('c1') });
    });
    expect(view.result.current.selectedProducts).toEqual(new Set(['p2']));
    expect(view.result.current.selectedVariants).toEqual({});
    view.unmount();
  });

  it('keeps the stored marks when the catalogue fails to load (AC-4)', async () => {
    const raw = JSON.stringify({ products: ['p1'], variants: { p1: 'v1' } });
    window.sessionStorage.setItem(storageKey, raw);
    fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });
    vi.stubGlobal('fetch', fetchMock);

    const view = mount();
    await waitFor(() => expect(view.result.current.view).toBe('failed'));
    expect(view.result.current.products).toHaveLength(0);
    expect(view.result.current.selectedProducts.size).toBe(0);
    expect(window.sessionStorage.getItem(storageKey)).toBe(raw);
    view.unmount();
  });

  it('saves without throwing when sessionStorage is unavailable (AC-7)', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });

    const view = mount();
    await waitFor(() => expect(view.result.current.products).toHaveLength(2));
    expect(() => view.result.current.saveSelectionForLogin()).not.toThrow();
    view.unmount();
  });
});

// AGE-1899 (finding 22): the server sorts by the language of the request cookie, so the order
// belongs to a language. Switching it must fetch that order without losing the marks or the page.
describe('switching the interface language on an open category', () => {
  const banana: Product = { ...p1, id: 'banana', name: 'Банан', nameEn: 'Banana' };
  const apple: Product = { ...p1, id: 'apple', name: 'Яблоко', nameEn: 'Apple' };
  // Not sorted by any name, so an order made in the browser cannot pass for the stored one.
  const last: Product = { ...p1, id: 'last', name: 'Авокадо', nameEn: 'Zucchini' };
  const russianOrder = ['banana', 'apple', 'last'];
  const englishOrder = ['apple', 'banana', 'last'];
  let locale: 'ru' | 'en';
  let failing: boolean;

  beforeEach(() => {
    locale = 'ru';
    failing = false;
    queryClient = new QueryClient({
      // The staleTime of the application: a cached answer is not fetched again on its own.
      defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } },
    });
    fetchMock = vi.fn(async () => {
      if (failing) throw new Error('network down');
      return Response.json(locale === 'en' ? [apple, banana, last] : [banana, apple, last]);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  function mountSwitchable() {
    const seen: Array<{ loading: boolean; count: number }> = [];
    const view = renderHook(
      () => {
        const value = useProductSelection('c1');
        seen.push({ loading: value.view !== 'ready', count: value.products.length });
        return value;
      },
      {
        wrapper: ({ children }) => (
          <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
          </NextIntlClientProvider>
        ),
      }
    );
    const switchTo = (next: 'ru' | 'en') => {
      locale = next;
      view.rerender();
    };
    const order = () => view.result.current.products.map(({ id }) => id);
    return { view, seen, switchTo, order };
  }

  it('shows the order of the new language, keeps the marks and never empties the page', async () => {
    const { view, seen, switchTo, order } = mountSwitchable();
    await waitFor(() => expect(order()).toEqual(russianOrder));
    act(() => view.result.current.selectVariant(banana, 'v1'));
    seen.length = 0;

    switchTo('en');
    await waitFor(() => expect(order()).toEqual(englishOrder));
    expect(view.result.current.selectedProducts).toEqual(new Set(['banana']));
    expect(view.result.current.selectedVariants).toEqual({ banana: 'v1' });

    switchTo('ru');
    await waitFor(() => expect(order()).toEqual(russianOrder));
    expect(view.result.current.selectedProducts).toEqual(new Set(['banana']));
    expect(view.result.current.selectedVariants).toEqual({ banana: 'v1' });
    expect(seen.every(({ loading, count }) => !loading && count === 3)).toBe(true);
    view.unmount();
  });

  it('keeps the products on the page when the new order cannot be fetched', async () => {
    const { view, switchTo, order } = mountSwitchable();
    await waitFor(() => expect(order()).toEqual(russianOrder));
    act(() => view.result.current.toggleProduct(banana));

    failing = true;
    switchTo('en');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(order()).toEqual(russianOrder);
    expect(view.result.current.view).toBe('ready');
    expect(view.result.current.selectedProducts).toEqual(new Set(['banana']));
    view.unmount();

    // The kept order is not mistaken for a fresh English answer.
    failing = false;
    const again = mountSwitchable();
    await waitFor(() => expect(again.order()).toEqual(englishOrder));
    again.view.unmount();
  });

  it.each([
    ['the category', () => queryKeys.categoryProducts('c1')],
    ['all products', () => queryKeys.products()],
  ])('refetches both languages after a change of %s', async (_name, key) => {
    const { view, switchTo, order } = mountSwitchable();
    await waitFor(() => expect(order()).toEqual(russianOrder));
    switchTo('en');
    await waitFor(() => expect(order()).toEqual(englishOrder));
    const before = fetchMock.mock.calls.length;

    await act(() => queryClient.invalidateQueries({ queryKey: key() }));
    expect(fetchMock).toHaveBeenCalledTimes(before + 1);
    switchTo('ru');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(before + 2));
    await waitFor(() => expect(order()).toEqual(russianOrder));
    view.unmount();
  });
});

describe('own variants (AGE-1980, FR-12)', () => {
  const own = { id: 'own', name: 'Топлёное', nameEn: 'Топлёное', isOwn: true };
  const shared = { ...p1.variants![0], isOwn: false };
  const milk = { ...p1, isGlobal: true, variants: [shared, own] };
  const target = { listId: 'supper', membership: 'm1', query: '', refusal: null, canAdd: true };
  const listCalls = () =>
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([url, init]) => [url, JSON.parse(init.body)]);

  beforeEach(() => {
    auth.data = { user: { id: 'anna' } };
    auth.status = 'authenticated';
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/products?categoryId=c1') return Response.json([milk]);
      if (url === '/api/lists')
        return Response.json([{ id: 'l1', name: 'Дом', isActive: true, _count: { items: 0 } }]);
      return Response.json(init?.method === 'POST' ? { createdItems: [] } : []);
    });
  });

  it('are left out in family mode, and neither a chosen nor a stored one gets into the list', async () => {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({ products: ['p1'], variants: { p1: 'own' } })
    );
    const { result, rerender } = renderHook(
      ({ family }: { family: boolean }) => useProductSelection('c1', family ? target : null),
      { wrapper, initialProps: { family: true } }
    );
    await waitFor(() => expect(result.current.products).toHaveLength(1));
    expect(result.current.products[0].variants).toEqual([shared]);
    await waitFor(() => expect(result.current.selectedProducts.has('p1')).toBe(true));
    expect(result.current.selectedVariants).toEqual({});

    rerender({ family: false });
    expect(result.current.products[0].variants).toEqual([shared, own]);
    act(() => result.current.selectVariant(result.current.products[0], 'own'));
    rerender({ family: true });
    await act(() => result.current.addToList());
    expect(listCalls()).toEqual([
      ['/api/family/lists/supper/items', { items: [{ productId: 'p1', variantId: null }] }],
    ]);
  });

  it('are bought as shared ones in a personal list', async () => {
    const { result } = mount();
    await waitFor(() => expect(result.current.products).toHaveLength(1));
    act(() => result.current.selectVariant(result.current.products[0], 'own'));
    await act(() => result.current.addToList());
    expect(listCalls()).toEqual([
      ['/api/lists/l1/items', { items: [{ productId: 'p1', variantId: 'own' }] }],
    ]);
  });
});
