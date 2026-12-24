import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '@/test/intl';
import HistoryPage from './page';

const router = vi.hoisted(() => ({ push: vi.fn() }));
const auth = vi.hoisted(() => ({
  data: undefined as { user: { id: string } } | null | undefined,
  status: 'loading' as 'loading' | 'authenticated' | 'unauthenticated',
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next-auth/react', () => ({
  useSession: () => auth,
}));

const completedAt = '2026-10-01T10:00:00.000Z';
let queryClient: QueryClient;
let restoreBody: unknown;

function showPage(locale: 'ru' | 'en' = 'ru') {
  return renderWithIntl(
    <QueryClientProvider client={queryClient}>
      <HistoryPage />
    </QueryClientProvider>,
    { locale }
  );
}

function renderHistory(listName: string | null | undefined, locale: 'ru' | 'en' = 'ru') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/history' && !init?.method) {
        return Response.json([{ id: 'history-b', listName, completedAt, items: [] }]);
      }
      if (url === '/api/history/history-b/restore' && init?.method === 'POST') {
        restoreBody = JSON.parse(String(init.body));
        return Response.json({ listId: 'restored-list', createdCount: 0, skippedCount: 0 });
      }
      throw new Error(`Unexpected request: ${url}`);
    })
  );
  return showPage(locale);
}

function completionDate(locale: 'ru' | 'en') {
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(completedAt));
}

beforeEach(() => {
  router.push.mockReset();
  auth.data = { user: { id: 'user-b' } };
  auth.status = 'authenticated';
  restoreBody = undefined;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

it('waits for the session before redirecting a direct history visit', () => {
  auth.data = undefined;
  auth.status = 'loading';
  renderHistory('На неделю');

  expect(router.push).not.toHaveBeenCalled();
});

describe('an unknown history is never called empty', () => {
  const EMPTY = 'История покупок пуста';
  const FAILED = 'Не удалось загрузить данные';

  it('says loading while the session is loading, before any request', () => {
    auth.data = undefined;
    auth.status = 'loading';
    renderHistory('На неделю');

    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.getByText('Загрузка...')).toBeVisible();
  });

  it('says loading while the request is pending', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {}))
    );
    showPage();

    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.getByText('Загрузка...')).toBeVisible();
  });

  it('says that loading failed, and the retry shows the answer', async () => {
    const get = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', get);
    showPage();
    await waitFor(() => expect(screen.queryByText('Загрузка...')).toBeNull());

    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
    get.mockResolvedValueOnce(
      Response.json([{ id: 'a', listName: 'На неделю', completedAt, items: [] }])
    );
    fireEvent.click(screen.getByRole('button', { name: 'Попробовать ещё раз' }));
    expect(await screen.findByText('На неделю')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('says empty after a successful empty answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json([]))
    );
    showPage();

    expect(await screen.findByText(EMPTY)).toBeVisible();
  });

  it('does not flicker after the last purchase is deleted', async () => {
    let answerRefresh!: (response: Response) => void;
    const get = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ id: 'a', listName: 'Дом', completedAt, items: [] }]))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockReturnValueOnce(new Promise((resolve) => (answerRefresh = resolve)));
    vi.stubGlobal('fetch', get);
    showPage();
    fireEvent.click(await screen.findByText('Дом'));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));

    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(await screen.findByText(EMPTY)).toBeVisible();
    expect(screen.queryByText('Загрузка...')).toBeNull();
    answerRefresh(Response.json([]));
  });
});

it('filters whole snapshots by list, bilingual product, variant or note without requesting more data', async () => {
  const orders = [
    {
      id: 'a',
      completedAt,
      listName: 'Weekend',
      items: [
        {
          productName: 'Молоко',
          productNameEn: 'Milk',
          variantName: 'Нежирное',
          variantNameEn: 'Skimmed',
          note: '2 cartons',
        },
      ],
    },
    { id: 'b', completedAt, listName: null, items: [] },
  ];
  const get = vi.fn().mockResolvedValue(Response.json(orders));
  vi.stubGlobal('fetch', get);
  showPage('en');
  const input = await screen.findByRole('searchbox');
  const search = (value: string) => fireEvent.change(input, { target: { value } });
  for (const term of ['  WEEKend ', 'молок', 'MILK', 'нежир', 'skim', 'carton']) {
    search(term);
    expect(screen.getByText('Weekend')).toBeVisible();
    expect(screen.queryByText('0 items')).not.toBeInTheDocument();
  }
  search('rice');
  expect(screen.queryByText('Weekend')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('No matching lists');
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(screen.getByText('0 items')).toBeVisible();
  expect(screen.getByText('Weekend')).toBeVisible();
  expect(get).toHaveBeenCalledTimes(1);
});

it.each([200, 404])(
  'allows cancel, reports delete failure and removes only the confirmed list on retry (%i)',
  async (status) => {
    const first = { id: 'a', completedAt, listName: 'Для дома', items: [] };
    const second = { id: 'b', completedAt, listName: 'Пикник', items: [] };
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([first, second]))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(Response.json([second]));
    vi.stubGlobal('fetch', request);
    showPage();
    fireEvent.click(await screen.findByText('Для дома'));
    const remove = screen.getByRole('button', { name: 'Удалить' });
    fireEvent.click(remove);
    const cancel = within(screen.getByRole('dialog')).getByRole('button', { name: 'Отмена' });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(remove).toHaveFocus();
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(remove);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Для дома')).toBeVisible();
    fireEvent.click(dialog.getByRole('button', { name: 'Удалить' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Не удалось');
    expect(request).toHaveBeenNthCalledWith(2, '/api/history/a', { method: 'DELETE' });
    fireEvent.click(dialog.getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Для дома')).not.toBeInTheDocument();
    expect(screen.getByText('Пикник')).toBeVisible();
    expect(request).toHaveBeenNthCalledWith(3, '/api/history/a', { method: 'DELETE' });
  }
);

it('redirects a confirmed unauthenticated visitor to login', async () => {
  auth.data = null;
  auth.status = 'unauthenticated';
  renderHistory('На неделю');

  await waitFor(() => expect(router.push).toHaveBeenCalledWith('/login'));
});

for (const locale of ['ru', 'en'] as const) {
  describe(`history list names (${locale})`, () => {
    it('shows the original name as the heading alongside the completion date and count', async () => {
      renderHistory('На неделю', locale);

      expect(await screen.findByRole('heading', { name: 'На неделю' })).toBeVisible();
      expect(screen.getByText(completionDate(locale))).toBeVisible();
      expect(screen.getByText(locale === 'ru' ? '0 товаров' : '0 items')).toBeVisible();
    });

    it.each(['', null, undefined, '   '])(
      'uses the completion date for a legacy name %s',
      async (name) => {
        renderHistory(name, locale);

        expect(await screen.findByRole('heading', { name: completionDate(locale) })).toBeVisible();
      }
    );

    it('restores without overriding the saved name with a date-based name', async () => {
      renderHistory('На неделю', locale);
      fireEvent.click(await screen.findByText(completionDate(locale)));
      fireEvent.click(
        screen.getByRole('button', {
          name: locale === 'ru' ? 'Восстановить в новый список' : 'Restore to a new list',
        })
      );

      await waitFor(() => expect(router.push).toHaveBeenCalledWith('/lists/restored-list'));
      expect(restoreBody).toEqual({});
    });

    it('uses a localized fallback only when restoring an unnamed legacy snapshot', async () => {
      renderHistory('', locale);
      fireEvent.click(await screen.findByRole('heading', { name: completionDate(locale) }));
      fireEvent.click(
        screen.getByRole('button', {
          name: locale === 'ru' ? 'Восстановить в новый список' : 'Restore to a new list',
        })
      );

      await waitFor(() => expect(router.push).toHaveBeenCalledWith('/lists/restored-list'));
      expect(restoreBody).toEqual({
        name: `${locale === 'ru' ? 'Список от' : 'List from'} ${completionDate(locale)}`,
      });
    });
  });
}

describe('product pictures in history (AGE-2088)', () => {
  const sourCream = {
    id: 'item-sour-cream',
    productId: 'sour-cream',
    variantId: null,
    productName: 'Сметана',
    productNameEn: 'Sour cream',
    // The address stored when the list was completed; the file behind it may be gone.
    productImageUrl: '/uploads/sour-cream-at-purchase.webp',
    imageTextLocale: null,
    localizedImages: null,
    categoryName: 'Молочное',
    categoryNameEn: 'Dairy',
    isCustom: false,
    variantName: null,
    variantNameEn: null,
    variantPicture: null,
    note: null,
    isPurchased: true,
    addedAt: completedAt,
  };

  async function openHistory(item: Record<string, unknown>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json([{ id: 'h', listName: 'Молочка', completedAt, items: [item] }])
      )
    );
    showPage();
    fireEvent.click(await screen.findByText('Молочка'));
    return screen.findByText('Сметана');
  }

  it('shows the shared placeholder, not a broken image, when the picture fails to load', async () => {
    await openHistory(sourCream);
    const img = screen.getByRole('img', { name: 'Сметана' });

    fireEvent.error(img);

    expect(screen.queryByRole('img', { name: 'Сметана' })).toBeNull();
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByTestId('product-placeholder')).toBeInTheDocument();
  });

  it("shows the product's current picture rather than the one stored at purchase time", async () => {
    await openHistory({
      ...sourCream,
      productPicture: {
        imageUrl: '/uploads/sour-cream-now.webp',
        imageTextLocale: null,
        localizedImages: null,
      },
    });

    const src = screen.getByRole('img', { name: 'Сметана' }).getAttribute('src') ?? '';
    expect(decodeURIComponent(src)).toContain('/uploads/sour-cream-now.webp');
  });

  it('falls back to the stored picture when the product has none now', async () => {
    await openHistory({
      ...sourCream,
      productPicture: { imageUrl: null, imageTextLocale: null, localizedImages: null },
    });

    const src = screen.getByRole('img', { name: 'Сметана' }).getAttribute('src') ?? '';
    expect(decodeURIComponent(src)).toContain('/uploads/sour-cream-at-purchase.webp');
  });
});
