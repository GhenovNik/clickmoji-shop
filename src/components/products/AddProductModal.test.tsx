import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductCard } from '@/lib/product-card';
import { renderWithIntl } from '@/test/intl';
import { cardVariant, productCard } from '@/test/product-cards';
import AddProductModal from './AddProductModal';

// The form shows the cards that exist for the name as it is typed now, and lets the person create
// only after that search has answered (AGE-1979, FR-7). The server answers are faked; what they
// mean is covered by the route tests.

const mocks = vi.hoisted(() => ({
  router: { push: vi.fn(), refresh: vi.fn() },
  session: { user: { id: 'user-1' } } as { user: { id: string } } | null,
  activeListId: 'list-1' as string | null,
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({
    data: mocks.session,
    status: mocks.session ? 'authenticated' : 'unauthenticated',
  }),
}));
vi.mock('@/hooks/useListsQuery', () => ({
  useActiveList: () => ({ activeListId: mocks.activeListId }),
}));

const OTHER = 'Нет, это другой товар';
const CREATE = 'Похожих товаров нет. Создать новый';
const AGAIN = 'Проверить ещё раз';

const milk = productCard('milk', 'Молоко', 'Milk');
const oatMilk = productCard('oat-milk', 'Овсяное молоко', 'Oat milk', 'words');
const apple = productCard('apple', 'Яблоко', 'Apple', 'exact', {
  imageUrl: '/uploads/apple.png',
  matchedVariant: {
    ...cardVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp'),
    imageUrl: '/uploads/honeycrisp.png',
  },
});

type Answer = Response | Promise<Response>;
let search: (term: string) => Answer;
let create: () => Answer;
let addItem: () => Answer;
let picture: () => Answer;
let network: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

const cards = (...found: ProductCard[]) => Response.json(found);
const choice = (body: Record<string, unknown>) =>
  Response.json(
    { code: 'PRODUCT_CHOICE_REQUIRED', error: 'Похожие товары уже есть.', cards: [], ...body },
    { status: 409 }
  );
const requests = (path: string) =>
  network.mock.calls
    .filter(([url]) => url.startsWith(path))
    .map(([, init]) => (init?.body ? JSON.parse(String(init.body)) : undefined));
const creations = () => requests('/api/products/smart-create');
const additions = () => requests('/api/lists/');

beforeEach(() => {
  mocks.session = { user: { id: 'user-1' } };
  mocks.activeListId = 'list-1';
  mocks.router.push.mockReset();
  search = () => cards();
  create = () => {
    throw new Error('unexpected creation');
  };
  addItem = () => Response.json({ createdItems: [{ id: 'item-1' }] });
  picture = () => Response.json({ imageUrl: '/preview.png' });
  network = vi.fn(async (url: string) => {
    if (url.startsWith('/api/search')) {
      return search(new URL(url, 'http://localhost').searchParams.get('q') ?? '');
    }
    if (url === '/api/products/smart-create') return create();
    if (url === '/api/categories') {
      return Response.json([
        {
          id: 'c1',
          name: 'Молочное',
          nameEn: 'Dairy',
          emoji: '🥛',
          isCustom: false,
          imageUrl: null,
          order: 1,
        },
        {
          id: 'dairy',
          name: 'Молочное',
          nameEn: 'Dairy',
          emoji: '🥛',
          isCustom: false,
          imageUrl: null,
          order: 2,
        },
      ]);
    }
    if (url === '/api/lists/list-1/items') return addItem();
    if (url === '/api/admin/products/pending-emoji') return picture();
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', network);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open() {
  renderWithIntl(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AddProductModal categoryId="c1" categoryName="Молочное" isOpen onClose={vi.fn()} />
    </QueryClientProvider>
  );
}
const field = () => screen.getByLabelText<HTMLInputElement>('Название товара');
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const submitByEnter = () => fireEvent.submit(field().closest('form')!);
const button = (name: string | RegExp) => screen.queryByRole('button', { name });

describe('the button depends on the answer for the current name', () => {
  it('exact: only the card can be chosen, also by Enter', async () => {
    search = () => cards(milk, oatMilk);
    open();
    type('молоко');
    expect(await screen.findByRole('button', { name: /^Молоко/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /^Овсяное молоко/ })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Такой товар уже есть');
    expect(button(OTHER)).toBeNull();
    expect(button(CREATE)).toBeNull();
    submitByEnter();
    expect(creations()).toEqual([]);
  });

  it('similar: "No, this is a different item" sends the name and the shown cards', async () => {
    search = () => cards(oatMilk);
    create = () => Response.json({ product: { id: 'new', name: 'Молоко', nameEn: 'Milk' } });
    open();
    type(' молоко ');
    fireEvent.click(await screen.findByRole('button', { name: OTHER }));
    expect(await screen.findByText('Товар "Молоко" создан!')).toBeVisible();
    expect(creations()).toEqual([
      {
        productName: 'молоко',
        categoryId: 'c1',
        confirmation: { name: 'молоко', rejected: ['oat-milk'] },
      },
    ]);
    expect(field().value).toBe('');
  });

  it('nothing found: creates with an empty list of rejected cards', async () => {
    create = () => Response.json({ product: { id: 'new', name: 'Тархун', nameEn: 'Tarragon' } });
    open();
    type('тархун');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    await screen.findByText('Товар "Тархун" создан!');
    expect(creations()[0].confirmation).toEqual({ name: 'тархун', rejected: [] });
  });

  it.each([
    ['an error', () => Response.json({ error: 'x' }, { status: 500 })],
    ['a page', () => new Response('<html>')],
    ['no list', () => Response.json({ error: 'x' })],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('the search gives %s: nothing can be created until a repeat answers', async (_name, fail) => {
    search = fail;
    open();
    type('тархун');
    const again = await screen.findByRole('button', { name: AGAIN });
    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось проверить');
    expect(button(CREATE)).toBeNull();
    submitByEnter();
    expect(creations()).toEqual([]);

    search = () => cards(oatMilk);
    fireEvent.click(again);
    expect(await screen.findByRole('button', { name: OTHER })).toBeEnabled();
  });

  it('while the search runs nothing can be created', async () => {
    search = () => new Promise(() => undefined);
    open();
    type('тархун');
    submitByEnter();
    await waitFor(() => expect(requests('/api/search')).toHaveLength(1));
    submitByEnter();
    expect(screen.getByText('Ищем похожие товары…')).toBeVisible();
    expect(button('Создать')).toBeDisabled();
    expect(creations()).toEqual([]);
  });

  it('a late answer for the old name does not replace the answer for the new one', async () => {
    let answerOld!: (response: Response) => void;
    search = (term) =>
      term === 'молоко' ? new Promise((resolve) => (answerOld = resolve)) : cards(oatMilk);
    open();
    type('молоко');
    await waitFor(() => expect(answerOld).toBeDefined());
    type('молоко овсяное');
    // The old name had no answer yet, and the new one is not searched for: no button to create.
    expect(button('Создать')).toBeDisabled();
    await screen.findByRole('button', { name: OTHER });
    await act(async () => answerOld(cards(milk)));
    expect(button(/^Молоко/)).toBeNull();
    expect(screen.getByRole('button', { name: OTHER })).toBeEnabled();
  });
});

describe('taking a card', () => {
  it('adds the product with the found variant to the active list, without a creation', async () => {
    search = () => cards(apple);
    open();
    type('ханикрисп');
    const card = await screen.findByRole('button', { name: /Яблоко \(Ханикрисп\)/ });
    expect(decodeURIComponent(card.querySelector('img')!.src)).toContain('honeycrisp.png');
    let finish!: (response: Response) => void;
    addItem = () => new Promise((resolve) => (finish = resolve));
    act(() => {
      fireEvent.click(card);
      fireEvent.click(card);
    });
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => finish(Response.json({})));
    expect(await screen.findByText('Товар "Яблоко (Ханикрисп)" добавлен в список')).toBeVisible();
    expect(screen.getByRole('link')).toHaveAttribute('href', '/lists/list-1');
    expect(additions()).toEqual([{ items: [{ productId: 'apple', variantId: 'honeycrisp' }] }]);
    expect(creations()).toEqual([]);
    expect(field().value).toBe('');
  });

  it('keeps the name and the cards when the addition fails', async () => {
    search = () => cards(milk);
    addItem = () => Response.json({ error: 'x' }, { status: 500 });
    open();
    type('молоко');
    fireEvent.click(await screen.findByRole('button', { name: /^Молоко/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Ошибка при добавлении товара');
    expect(field().value).toBe('молоко');
    expect(button(/^Молоко/)).toBeEnabled();
  });

  it('without an active list asks to choose one; without a session leads to the login', async () => {
    search = () => cards(milk);
    mocks.activeListId = null;
    open();
    type('молоко');
    fireEvent.click(await screen.findByRole('button', { name: /^Молоко/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('Сначала выберите список покупок');
    mocks.session = null;
    type('молоко ');
    fireEvent.click(await screen.findByRole('button', { name: /^Молоко/ }));
    expect(mocks.router.push).toHaveBeenCalledWith('/login');
    expect(additions()).toEqual([]);
  });

  it('draws our placeholder and no font emoji for a card without a picture', async () => {
    search = () => cards({ ...milk, emoji: '🥛' } as ProductCard);
    open();
    type('молоко');
    const card = await screen.findByRole('button', { name: /^Молоко/ });
    expect(within(card).getByTestId('product-placeholder')).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

describe('the server asks for a choice (409)', () => {
  const draft = { nameRu: 'Молоко овсяное', nameEn: 'Oat milk', categoryId: 'dairy' };

  it('shows the cards and the draft, and the next press confirms exactly them', async () => {
    create = () => choice({ cards: [oatMilk], canReject: true, draft });
    open();
    type('тархун');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    expect(await screen.findByRole('button', { name: /^Овсяное молоко/ })).toBeVisible();
    expect(screen.getByText('Новый товар: Молоко овсяное')).toBeVisible();

    create = () => Response.json({ product: { id: 'new', name: 'Молоко овсяное', nameEn: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: OTHER }));
    await screen.findByText('Товар "Молоко овсяное" создан!');
    expect(creations()[1]).toEqual({
      productName: 'тархун',
      categoryId: 'c1',
      draft,
      confirmation: { name: 'тархун', rejected: ['oat-milk'], draft },
    });
  });

  it('an exact card of the draft can only be taken', async () => {
    create = () => choice({ cards: [milk], canReject: false, draft });
    open();
    type('тархун');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    expect(await screen.findByRole('button', { name: /^Молоко/ })).toBeVisible();
    expect(button(OTHER)).toBeNull();
    expect(button(CREATE)).toBeNull();
    submitByEnter();
    expect(creations()).toHaveLength(1);
  });

  it('AC-6: shows the proposed draft in the modal and saves nothing before confirm (cancel drops it)', async () => {
    const draft = { nameRu: 'Комб', nameEn: 'Kombucha', categoryId: 'c1' };
    create = () =>
      Response.json(
        {
          code: 'PRODUCT_CONFIRMATION_REQUIRED',
          error: 'Подтвердите создание нового товара.',
          cards: [],
          canReject: false,
          draft,
        },
        { status: 409 }
      );
    open();
    type('Комб');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));

    const draftGroup = await screen.findByRole('group', { name: 'Новый товар' });
    expect(field().value).toBe('Комб');
    expect(within(draftGroup).getByText('Новый товар: Комб')).toBeVisible();
    expect(within(draftGroup).getByLabelText<HTMLSelectElement>('Категория').value).toBe('c1');
    expect(creations()).toEqual([
      {
        productName: 'Комб',
        categoryId: 'c1',
        confirmation: { name: 'Комб', rejected: [] },
      },
    ]);

    // Cancel inside the draft form sends nothing and keeps the product unsaved.
    fireEvent.click(within(draftGroup).getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('group', { name: 'Новый товар' })).toBeNull();
    expect(creations()).toHaveLength(1);
    expect(screen.queryByText(/создан!/)).toBeNull();

    // Pressing create again and then confirming saves exactly the shown draft.
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    const reopened = await screen.findByRole('group', { name: 'Новый товар' });
    create = () => Response.json({ product: { id: 'new', name: 'Комб', nameEn: 'Kombucha' } });
    fireEvent.click(within(reopened).getByRole('button', { name: 'Создать товар' }));
    expect(await screen.findByText('Товар "Комб" создан!')).toBeVisible();
    expect(creations()[2]).toEqual({
      productName: 'Комб',
      categoryId: 'c1',
      draft,
      confirmation: { name: 'Комб', rejected: [], draft },
    });
  });

  it('a changed name drops the choice and its draft', async () => {
    create = () => choice({ cards: [oatMilk], canReject: true, draft });
    open();
    type('тархун');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    await screen.findByRole('button', { name: OTHER });
    type('эстрагон');
    expect(button(/^Овсяное молоко/)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    await waitFor(() => expect(creations()).toHaveLength(2));
    expect(creations()[1]).toEqual({
      productName: 'эстрагон',
      categoryId: 'c1',
      confirmation: { name: 'эстрагон', rejected: [] },
    });
  });

  it('AC-8: a product that appeared meanwhile is offered as a card and added only on pick', async () => {
    create = () => Response.json({ exists: true, product: apple });
    open();
    type('ханикрисп');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    expect(await screen.findByRole('status')).toHaveTextContent('Такой товар уже есть');
    expect(additions()).toEqual([]);
    expect(creations()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Яблоко \(Ханикрисп\)/ }));
    await waitFor(() => expect(additions()).toHaveLength(1));
    expect(additions()[0].items[0].variantId).toBe('honeycrisp');
  });

  it('AC-9: missing category proposal in modal keeps save disabled until a category is chosen', async () => {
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
    open();
    type('Комб');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));

    const draftGroup = await screen.findByRole('group', { name: 'Новый товар' });
    const categoryField = within(draftGroup).getByLabelText<HTMLSelectElement>('Категория');
    await waitFor(() => expect(categoryField.querySelector('option[value="c1"]')).not.toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(categoryField.value).toBe('');
    expect(within(draftGroup).getByRole('button', { name: 'Создать товар' })).toBeDisabled();

    fireEvent.change(categoryField, { target: { value: 'c1' } });
    const saveButton = within(draftGroup).getByRole('button', { name: 'Создать товар' });
    expect(saveButton).toBeEnabled();

    create = () => Response.json({ product: { id: 'komb-1', name: 'Комб', nameEn: 'Kombucha' } });
    fireEvent.click(saveButton);
    expect(await screen.findByText('Товар "Комб" создан!')).toBeVisible();
    expect(creations()[1]).toEqual({
      productName: 'Комб',
      categoryId: 'c1',
      draft: { ...partialDraft, categoryId: 'c1' },
      confirmation: {
        name: 'Комб',
        rejected: [],
        draft: { ...partialDraft, categoryId: 'c1' },
      },
    });
  });
});

describe('the result of a creation', () => {
  it.each([
    ['similar cards', () => cards(oatMilk), OTHER],
    ['an empty search', () => cards(), CREATE],
  ])('after %s offers a picture and asks for it only on a press', async (_name, found, press) => {
    search = found;
    create = () =>
      Response.json({
        product: { id: 'new', name: 'Тархун', nameEn: 'Tarragon' },
        emojiOffer: { scope: 'scope-1', available: true, reason: null },
      });
    open();
    type('тархун');
    fireEvent.click(await screen.findByRole('button', { name: press }));
    const generate = await screen.findByRole('button', { name: 'Сгенерировать' });
    expect(requests('/api/admin/products/pending-emoji')).toEqual([]);
    fireEvent.click(generate);
    await screen.findByRole('button', { name: 'Сохранить картинку' });
    expect(requests('/api/admin/products/pending-emoji')).toEqual([
      { scope: 'scope-1', productId: 'new' },
    ]);
  });

  it('shows the translated server error and keeps the name', async () => {
    create = () =>
      Response.json({ error: 'ИИ не настроен. Обратитесь к администратору.' }, { status: 500 });
    open();
    type('Тархун');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ИИ не настроен');
    expect(field().value).toBe('Тархун');
  });

  it('shows its own text when the answer has none', async () => {
    create = () => new Response('<html>', { status: 502 });
    open();
    type('Тархун');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Ошибка при создании товара');
  });

  it('does not show the model reasoning, which is English whatever the interface language', async () => {
    create = () =>
      Response.json({
        product: { id: 'new', name: 'Молоко', nameEn: 'Milk' },
        aiSuggestion: { reasoning: 'Milk has a perfect Unicode emoji' },
      });
    open();
    type('Молоко');
    fireEvent.click(await screen.findByRole('button', { name: CREATE }));
    const status = await screen.findByText(/создан!/);
    expect(status.textContent).not.toContain('Unicode');
  });
});
