import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithIntl } from '@/test/intl';
import { queryKeys } from '@/lib/query-keys';
import { cardVariant, productCard } from '@/test/product-cards';

// Search results show the product, its category and its variants in the active language.

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } }, status: 'authenticated' }),
}));

const { default: ProductSearch } = await import('@/components/ProductSearch');

const result = {
  id: 'milk',
  name: 'Молоко',
  nameEn: 'Milk',
  isCustom: true,
  imageUrl: '/uploads/milk-ru.png',
  localizedImages: { en: '/uploads/milk-en.png' },
  variants: [{ id: 'v-1', name: 'Обезжиренное', nameEn: 'Skimmed' }],
  match: 'exact',
  matchedVariant: null,
  category: {
    id: 'dairy',
    name: 'Молочное',
    nameEn: 'Dairy',
    emoji: '🥛',
    isCustom: false,
    imageUrl: null,
  },
};

function mockSearch(products: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.startsWith('/api/search')) return new Response(JSON.stringify(products));
      if (url === '/api/lists') return new Response(JSON.stringify([]));
      throw new Error(`unexpected fetch ${url}`);
    })
  );
}

function mockCreateFailure(answer: Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.startsWith('/api/search')) return new Response(JSON.stringify([]));
      if (url === '/api/lists') {
        return new Response(
          JSON.stringify([
            {
              id: 'list-1',
              name: 'Список',
              isActive: true,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              _count: { items: 0 },
            },
          ])
        );
      }
      if (url === '/api/products/smart-create') return answer;
      throw new Error(`unexpected fetch ${url}`);
    })
  );
}

function renderSearch(locale: 'ru' | 'en') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  renderWithIntl(
    <Wrapper>
      <ProductSearch />
    </Wrapper>,
    { locale }
  );
}

const pictureSrc = (alt: string) =>
  decodeURIComponent(screen.getByRole('img', { name: alt }).getAttribute('src') ?? '');

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('product search', () => {
  it('shows a result with its English name, category, variant and picture in English', async () => {
    mockSearch([result]);
    renderSearch('en');

    fireEvent.change(screen.getByPlaceholderText('Search products...'), {
      target: { value: 'milk' },
    });

    expect(await screen.findByText('Milk')).toBeTruthy();
    expect(screen.getByText('Dairy')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Skimmed' })).toBeTruthy();
    expect(screen.queryByText('Молоко')).toBeNull();
    expect(pictureSrc('Milk')).toContain('milk-en.png');
  });

  it('keeps the main picture in English when there is no English one', async () => {
    mockSearch([{ ...result, localizedImages: undefined }]);
    renderSearch('en');

    fireEvent.change(screen.getByPlaceholderText('Search products...'), {
      target: { value: 'milk' },
    });

    expect(await screen.findByText('Milk')).toBeTruthy();
    expect(pictureSrc('Milk')).toContain('milk-ru.png');
  });

  it('shows the Russian copy and names in Russian', async () => {
    mockSearch([]);
    renderSearch('ru');

    fireEvent.change(screen.getByPlaceholderText('Поиск товаров...'), {
      target: { value: 'тархун' },
    });

    expect(await screen.findByText('Ничего не найдено')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Создать через AI/ })).toBeTruthy();
  });

  it('shows the localized failure when the AI create answer is not JSON', async () => {
    mockCreateFailure(new Response('<html>Bad gateway</html>', { status: 500 }));
    renderSearch('ru');

    fireEvent.change(screen.getByPlaceholderText('Поиск товаров...'), {
      target: { value: 'сметана' },
    });
    fireEvent.click((await screen.findAllByRole('button', { name: /Создать через AI/ }))[0]);

    expect(await screen.findByText(/Ошибка при создании товара/)).toBeTruthy();
    expect(screen.queryByText(/valid JSON/)).toBeNull();
  });

  it('shows the server message for a failed AI create in the request language', async () => {
    mockCreateFailure(
      new Response(JSON.stringify({ error: 'Нет категорий. Обратитесь к администратору.' }), {
        status: 400,
      })
    );
    renderSearch('ru');

    fireEvent.change(screen.getByPlaceholderText('Поиск товаров...'), {
      target: { value: 'сметана' },
    });
    fireEvent.click((await screen.findAllByRole('button', { name: /Создать через AI/ }))[0]);

    expect(await screen.findByText('Нет категорий. Обратитесь к администратору.')).toBeTruthy();
  });

  it('asks for and caches results per interface language', async () => {
    mockSearch([]);
    renderSearch('en');

    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'milk' } });
    await screen.findByText(/nothing found/i);

    const searchUrls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.startsWith('/api/search'));
    expect(searchUrls.at(-1)).toBe('/api/search?q=milk&locale=en');
    expect(queryKeys.searchQuery('milk', 'en')).not.toEqual(queryKeys.searchQuery('milk', 'ru'));
  });
});

describe('an existing card instead of a new product (AGE-1979)', () => {
  const apple = productCard('apple', 'Яблоко', 'Apple', 'exact', {
    matchedVariant: cardVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp'),
    variants: [cardVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp')],
  });
  const oatMilk = productCard('oat-milk', 'Овсяное молоко', 'Oat milk', 'words');
  const draft = { nameRu: 'Молоко овсяное', nameEn: 'Oat milk', categoryId: 'dairy' };
  let search: () => Response;
  let create: () => Response;
  let network: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
  const bodies = (path: string) =>
    network.mock.calls
      .filter(([url, init]) => url.startsWith(path) && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)));

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    search = () => Response.json([]);
    network = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/search')) return search();
      if (url === '/api/lists') return Response.json([{ id: 'list-1', isActive: true }]);
      if (url === '/api/categories') {
        return Response.json([
          {
            id: 'dairy',
            name: 'Молочное',
            nameEn: 'Dairy',
            emoji: '🥛',
            isCustom: false,
            imageUrl: null,
            order: 1,
          },
          {
            id: 'drinks',
            name: 'Напитки',
            nameEn: 'Drinks',
            emoji: '🥤',
            isCustom: false,
            imageUrl: null,
            order: 2,
          },
        ]);
      }
      if (url === '/api/products/smart-create') return create();
      if (url === '/api/lists/list-1/items' && init) return Response.json({});
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', network);
    renderSearch('ru');
  });
  const type = (value: string) =>
    fireEvent.change(screen.getByPlaceholderText('Поиск товаров...'), { target: { value } });
  const pressCreate = async () =>
    fireEvent.click(await screen.findByRole('button', { name: /Создать через AI/ }));

  it('adds the found variant without a select, and a product without a silent variant', async () => {
    const plain = productCard('milk', 'Молоко', 'Milk', 'words', { variants: apple.variants });
    search = () => Response.json([apple, plain]);
    type('ханикрисп');
    const card = await screen.findByRole('button', { name: /Яблоко \(Ханикрисп\)/ });
    expect(within(card).queryByRole('combobox')).toBeNull();
    expect(within(card).getByTestId('product-placeholder')).toBeInTheDocument();
    await waitFor(() => expect(network).toHaveBeenCalledWith('/api/lists'));
    fireEvent.click(card);
    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(1));
    type('молоко');
    const product = await screen.findByRole('button', { name: /^Молоко/ });
    await waitFor(() => expect(product).toBeEnabled());
    fireEvent.click(product);
    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(2));
    expect(bodies('/api/lists/').map(({ items }) => items[0])).toEqual([
      { productId: 'apple', variantId: 'honeycrisp' },
      { productId: 'milk', variantId: null },
    ]);
  });

  it('AC-8: shows the existing card returned by smart-create and adds it with its variant only after pick', async () => {
    create = () => Response.json({ exists: true, product: apple });
    type('ханикрисп');
    await pressCreate();
    const card = await screen.findByRole('button', { name: /Яблоко \(Ханикрисп\)/ });
    expect(bodies('/api/lists/')).toEqual([]);
    expect(bodies('/api/products/smart-create').filter((body) => body.draft)).toEqual([]);

    fireEvent.click(card);
    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(1));
    expect(bodies('/api/lists/')).toEqual([
      { items: [{ productId: 'apple', variantId: 'honeycrisp' }] },
    ]);
  });

  it('409: shows the cards and creates only after they are rejected', async () => {
    create = () =>
      Response.json(
        { error: 'Похожие товары уже есть.', cards: [oatMilk], canReject: true, draft },
        { status: 409 }
      );
    type('тархун');
    await pressCreate();
    expect(await screen.findByRole('button', { name: /^Овсяное молоко/ })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Новый товар: Молоко овсяное')).toBeVisible();

    create = () => Response.json({ product: { id: 'new', name: 'Молоко овсяное', nameEn: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: /Нет, это другой товар/ }));
    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(1));
    expect(bodies('/api/products/smart-create')).toEqual([
      { productName: 'тархун', confirmation: { name: 'тархун', rejected: [] } },
      {
        productName: 'тархун',
        draft,
        confirmation: { name: 'тархун', rejected: ['oat-milk'], draft },
      },
    ]);
  });

  it('409 with an exact card: the card can be taken and nothing can be created', async () => {
    create = () => Response.json({ error: 'x', cards: [apple], canReject: false }, { status: 409 });
    type('тархун');
    await pressCreate();
    const card = await screen.findByRole('button', { name: /Яблоко \(Ханикрисп\)/ });
    expect(screen.queryByRole('button', { name: /другой товар|Создать/ })).toBeNull();
    fireEvent.click(card);
    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(1));
    expect(bodies('/api/lists/')[0].items[0].variantId).toBe('honeycrisp');
  });

  it('AC-3: pressing create opens a prefilled form with name and category without creating or adding to list', async () => {
    const proposal = { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'drinks' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: proposal,
        },
        { status: 409 }
      );
    type('Комб');
    await pressCreate();

    const nameField = await screen.findByLabelText<HTMLInputElement>('Название товара');
    expect(nameField.value).toBe('Комб');
    const categoryField = screen.getByLabelText<HTMLSelectElement>('Категория');
    expect(categoryField.value).toBe('drinks');
    expect(
      await within(categoryField).findByRole('option', { name: 'Напитки' })
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Создать товар' })).toBeEnabled();
    expect(bodies('/api/products/smart-create').filter((body) => body.draft)).toEqual([]);
    expect(bodies('/api/lists/')).toEqual([]);
  });

  it('AC-4: cancelling the draft form sends no draft create request and adds nothing to the list', async () => {
    const proposal = { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'drinks' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: proposal,
        },
        { status: 409 }
      );
    type('Комб');
    await pressCreate();

    await screen.findByLabelText('Название товара');
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));

    expect(screen.queryByLabelText('Название товара')).toBeNull();
    expect(bodies('/api/products/smart-create').filter((body) => body.draft)).toEqual([]);
    expect(bodies('/api/lists/')).toEqual([]);
  });

  it('AC-5: confirming sends the shown draft (with changed category) and adds the product to the active list', async () => {
    const proposal = { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'drinks' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: proposal,
        },
        { status: 409 }
      );
    type('Комб');
    await pressCreate();

    const categoryField = await screen.findByLabelText<HTMLSelectElement>('Категория');
    await within(categoryField).findByRole('option', { name: 'Молочное' });
    fireEvent.change(categoryField, { target: { value: 'dairy' } });
    const expectedDraft = { ...proposal, categoryId: 'dairy' };

    create = () =>
      Response.json({
        product: { id: 'komb-1', name: 'Комб', nameEn: 'Kombucha' },
      });
    fireEvent.click(screen.getByRole('button', { name: 'Создать товар' }));

    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(1));
    expect(bodies('/api/products/smart-create')).toEqual([
      { productName: 'Комб', confirmation: { name: 'Комб', rejected: [] } },
      {
        productName: 'Комб',
        draft: expectedDraft,
        confirmation: { name: 'Комб', rejected: [], draft: expectedDraft },
      },
    ]);
    expect(bodies('/api/lists/')).toEqual([{ items: [{ productId: 'komb-1', variantId: null }] }]);
  });

  it('editing the name disables confirmation until a fresh proposal is requested', async () => {
    const initialDraft = { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'drinks' };
    const updatedDraft = { nameRu: 'Комбуча', nameEn: 'Kombucha', categoryId: 'drinks' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: initialDraft,
        },
        { status: 409 }
      );
    type('Комб');
    await pressCreate();

    const nameField = await screen.findByLabelText<HTMLInputElement>('Название товара');
    fireEvent.change(nameField, { target: { value: 'Комбуча' } });

    expect(screen.queryByRole('button', { name: 'Создать товар' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Проверить новое название' })).toBeEnabled();
    expect(screen.getByLabelText('Категория')).toBeDisabled();

    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: updatedDraft,
        },
        { status: 409 }
      );
    fireEvent.click(screen.getByRole('button', { name: 'Проверить новое название' }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Создать товар' })).toBeEnabled()
    );
    expect(bodies('/api/products/smart-create')).toEqual([
      { productName: 'Комб', confirmation: { name: 'Комб', rejected: [] } },
      { productName: 'Комбуча', confirmation: { name: 'Комбуча', rejected: [] } },
    ]);
  });

  it('AC-9: missing category proposal requires manual choice before saving (also after name edit)', async () => {
    const partialDraft = { nameRu: 'Комб', nameEn: 'Kombucha' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: partialDraft,
        },
        { status: 409 }
      );
    type('Комб');
    await pressCreate();

    const categoryField = await screen.findByLabelText<HTMLSelectElement>('Категория');
    await within(categoryField).findByRole('option', { name: 'Напитки' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(categoryField.value).toBe('');
    expect(screen.getByRole('button', { name: 'Создать товар' })).toBeDisabled();
    expect(bodies('/api/products/smart-create').filter((body) => body.draft)).toEqual([]);

    // Editing the name and getting another proposal without category keeps save disabled.
    fireEvent.change(screen.getByLabelText('Название товара'), { target: { value: 'Комбуча' } });
    const updatedPartialDraft = { nameRu: 'Комбуча', nameEn: 'Kombucha' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft: updatedPartialDraft,
        },
        { status: 409 }
      );
    fireEvent.click(screen.getByRole('button', { name: 'Проверить новое название' }));

    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Название товара').value).toBe('Комбуча')
    );
    const updatedCategoryField = screen.getByLabelText<HTMLSelectElement>('Категория');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(updatedCategoryField.value).toBe('');
    expect(screen.getByRole('button', { name: 'Создать товар' })).toBeDisabled();

    // Choosing a category enables save and sends the chosen categoryId.
    fireEvent.change(updatedCategoryField, { target: { value: 'drinks' } });
    const saveButton = screen.getByRole('button', { name: 'Создать товар' });
    expect(saveButton).toBeEnabled();

    create = () =>
      Response.json({ product: { id: 'komb-2', name: 'Комбуча', nameEn: 'Kombucha' } });
    fireEvent.click(saveButton);
    await waitFor(() => expect(bodies('/api/lists/')).toHaveLength(1));
    expect(bodies('/api/products/smart-create').filter((body) => body.draft)).toEqual([
      {
        productName: 'Комбуча',
        draft: { ...updatedPartialDraft, categoryId: 'drinks' },
        confirmation: {
          name: 'Комбуча',
          rejected: [],
          draft: { ...updatedPartialDraft, categoryId: 'drinks' },
        },
      },
    ]);
  });

  it('a failed search is not "nothing found": it can be repeated, not skipped', async () => {
    search = () => Response.json({ error: 'x' }, { status: 500 });
    type('тархун');
    const again = await screen.findByRole('button', { name: 'Проверить ещё раз' });
    expect(screen.queryByText('Ничего не найдено')).toBeNull();
    expect(screen.queryByRole('button', { name: /Создать/ })).toBeNull();
    search = () => Response.json([]);
    fireEvent.click(again);
    expect(await screen.findByRole('button', { name: /Создать через AI/ })).toBeEnabled();
  });
});
