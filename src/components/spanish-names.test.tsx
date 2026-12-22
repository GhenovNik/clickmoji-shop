import type { ReactElement } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/i18n/config';
import HistoryPage from '@/app/history/page';
import CategoryForm from '@/components/admin/categories/CategoryForm';
import ProductForm, { type FormData as ProductBody } from '@/components/admin/products/ProductForm';
import AddProductModal from '@/components/products/AddProductModal';
import ProductSearch from '@/components/ProductSearch';
import { messages } from '@/i18n/messages';
import { renderWithIntl } from '@/test/intl';
import { productCard } from '@/test/product-cards';

// What a shopper reads in Spanish, what the owner's forms send, and the text of the button while a
// draft is only being prepared (AGE-2095). The server answers are faked.

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } }, status: 'authenticated' }),
}));
vi.mock('@/hooks/useListsQuery', () => ({
  listsQueryKey: ['lists'],
  useActiveList: () => ({ activeListId: 'list-1' }),
}));
vi.mock('@/lib/uploadthing', () => ({
  useUploadThing: () => ({ startUpload: vi.fn(), isUploading: false }),
}));

const dairy = {
  id: 'dairy',
  name: 'Молочное',
  nameEn: 'Dairy',
  nameEs: 'Lácteos de casa',
  emoji: '🧺',
  isCustom: false,
  imageUrl: null,
  order: 1,
};
let found: unknown[];
let history: unknown[];
let create: () => Response | Promise<Response>;
let addItem: () => Response | Promise<Response>;
const sent: { url: string; body: unknown }[] = [];

beforeEach(() => {
  found = [];
  history = [];
  sent.length = 0;
  addItem = () => Response.json({ createdItems: [{ id: 'item-1' }] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push({ url, body: JSON.parse(String(init.body)) });
      if (url.startsWith('/api/search')) return Response.json(found);
      if (url === '/api/products/smart-create') return create();
      if (url === '/api/categories') return Response.json([dairy]);
      if (url === '/api/history') return Response.json(history);
      if (url === '/api/lists/list-1/items') return addItem();
      throw new Error(`unexpected fetch ${url}`);
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (ui: ReactElement, locale: Locale) =>
  renderWithIntl(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
    { locale }
  );
const modal = (
  <AddProductModal categoryId="dairy" categoryName="Lácteos" isOpen onClose={vi.fn()} />
);
const copy = (locale: Locale) => messages[locale].catalog;
const proposal = {
  nameRu: 'Батат',
  nameEn: 'Sweet potato',
  nameEs: 'boniato',
  categoryId: 'dairy',
};
const askToConfirm = () =>
  Response.json(
    {
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      error: 'Confirma',
      cards: [],
      canReject: false,
      draft: proposal,
    },
    { status: 409 }
  );
/** A request that stays open until the test lets it go. */
function held() {
  let release!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => (release = resolve));
  return { response, release: (value: Response) => act(async () => release(value)) };
}

const places = [
  {
    name: 'the search',
    ui: <ProductSearch />,
    field: (locale: Locale) =>
      screen.getByPlaceholderText<HTMLInputElement>(copy(locale).search.placeholder),
    press: (locale: Locale) => copy(locale).search.createWithAi,
    texts: {
      ru: 'Готовим черновик (5-10 сек)...',
      en: 'Preparing a draft (5-10 sec)...',
      es: 'Preparando un borrador (5-10 s)...',
    },
  },
  {
    name: 'the product form',
    ui: modal,
    field: (locale: Locale) =>
      screen.getByLabelText<HTMLInputElement>(copy(locale).addProduct.nameLabel),
    press: (locale: Locale) => copy(locale).shared.noSimilarCreate,
    texts: {
      ru: 'Готовим черновик (может занять 5-10 сек)...',
      en: 'Preparing a draft (may take 5-10 sec)...',
      es: 'Preparando un borrador (puede tardar 5-10 s)...',
    },
  },
];

describe.each(places)('creating from $name', ({ ui, field, press, texts }) => {
  it.each(['ru', 'en', 'es'] as const)(
    '%s: says that a draft is being prepared, then saves the draft that was shown',
    async (locale) => {
      const answer = held();
      create = () => answer.response;
      show(ui, locale);
      fireEvent.change(field(locale), { target: { value: 'boniato' } });
      fireEvent.click(await screen.findByRole('button', { name: press(locale) }));

      expect(await screen.findByText(texts[locale])).toBeVisible();
      expect(screen.queryByText(/Создание|Creating|Creando/)).toBeNull();
      await answer.release(askToConfirm());

      const confirm = await screen.findByRole('button', { name: copy(locale).createForm.confirm });
      expect(screen.queryByText(texts[locale])).toBeNull();
      create = () => Response.json({ product: { id: 'new', name: 'Батат', nameEn: 'x' } });
      const adding = held();
      addItem = () => adding.response;
      fireEvent.click(confirm);
      await waitFor(() =>
        expect(sent.filter(({ url }) => url === '/api/products/smart-create')).toHaveLength(2)
      );
      expect(screen.queryByText(texts[locale])).toBeNull();
      expect(sent[1].body).toMatchObject({
        productName: 'boniato',
        draft: proposal,
        confirmation: { name: 'boniato', rejected: [], draft: proposal },
      });
      await adding.release(Response.json({ createdItems: [{ id: 'item-1' }] }));
    }
  );
});

it('shows the found names in Spanish and marks an English fallback as English', async () => {
  found = [
    productCard('oats', 'Штука', 'Gadget', 'exact', {
      nameEs: 'Cosa rara',
      category: dairy,
      variants: [
        {
          id: 'v',
          name: 'Вид',
          nameEn: 'Kind',
          nameEs: 'Especie',
          imageUrl: null,
          imageTextLocale: null,
          localizedImages: null,
        },
      ],
    }),
    productCard('plain', 'Другое', 'Doohickey', 'words'),
  ];
  show(<ProductSearch />, 'es');
  fireEvent.change(screen.getByPlaceholderText(copy('es').search.placeholder), {
    target: { value: 'cosa' },
  });
  expect((await screen.findByText('Cosa rara')).closest('[lang]')).toHaveAttribute('lang', 'es');
  expect(screen.getByText('Lácteos de casa')).toBeVisible();
  expect(screen.getByRole('option', { name: 'Especie' })).toBeInTheDocument();
  // One line, not two, and read out as English.
  expect(screen.getAllByText('Doohickey')).toHaveLength(1);
  expect(screen.getByText('Doohickey').closest('[lang]')).toHaveAttribute('lang', 'en');
  expect(screen.queryByText('Другое')).toBeNull();
});

it.each(places)('$name names the language of a variant apart from its product', async (place) => {
  const matchedVariant = {
    id: 'v',
    name: 'Вид',
    nameEn: 'Kind',
    nameEs: null,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
  };
  found = [
    productCard('oats', 'Штука', 'Gadget', 'exact', {
      nameEs: 'Cosa rara',
      variants: [matchedVariant],
      matchedVariant,
    }),
  ];
  show(place.ui, 'es');
  fireEvent.change(place.field('es'), { target: { value: 'kind' } });
  const variant = await screen.findByText('Kind');
  expect(variant).toHaveAttribute('lang', 'en');
  expect(variant.parentElement).toHaveTextContent('Cosa rara (Kind)');
  expect(variant.parentElement).toHaveAttribute('lang', 'es');
});

it('shows and searches the Spanish names of an old list', async () => {
  const completedAt = '2026-10-01T10:00:00.000Z';
  const item = {
    id: 'i',
    productId: 'p',
    productName: 'Штука',
    productNameEn: 'Gadget',
    productNameEs: 'Cosa rara',
    variantId: 'v',
    variantName: 'Вид',
    variantNameEn: 'Kind',
    variantNameEs: 'Especie única',
    categoryName: 'Полка',
    categoryNameEn: 'Shelf',
    categoryNameEs: 'Estante',
    quantity: 1,
    productPicture: null,
    variantPicture: null,
  };
  history = [
    { id: 'a', completedAt, listName: 'Finde', items: [item] },
    { id: 'b', completedAt, listName: 'Otra', items: [] },
  ];
  show(<HistoryPage />, 'es');
  const input = await screen.findByRole('searchbox');
  for (const term of ['cosa rara', 'ESPECIE', 'gadget', 'штука']) {
    fireEvent.change(input, { target: { value: term } });
    expect(screen.getByText('Finde')).toBeVisible();
    expect(screen.queryByText('Otra')).toBeNull();
  }
});

describe("the owner's forms stay in Russian and send the Spanish name", () => {
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
  const product = {
    id: 'p',
    name: 'Штука',
    nameEn: 'Gadget',
    nameEs: 'Cosa',
    emoji: '',
    isCustom: false,
    imageUrl: null,
    localizedImages: null,
    categoryId: 'dairy',
    variants: [{ id: 'v', name: 'Вид', nameEn: 'Kind', nameEs: 'Especie' }],
  };

  it('for a product and its variant', async () => {
    const onSubmit = vi.fn<(data: ProductBody) => Promise<void>>(async () => undefined);
    renderWithIntl(
      <ProductForm product={product} categories={[dairy]} onSubmit={onSubmit} onCancel={vi.fn()} />
    );
    const [own, variant] = screen.getAllByLabelText<HTMLInputElement>('Название (ES)');
    expect([own.value, variant.value]).toEqual(['Cosa', 'Especie']);
    expect([own.maxLength, variant.maxLength]).toEqual([120, 120]);
    fireEvent.change(own, { target: { value: 'Cosa nueva' } });
    fireEvent.change(variant, { target: { value: '' } });
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      nameEs: 'Cosa nueva',
      variants: [{ id: 'v', nameEs: '' }],
    });
  });

  it('for a category', async () => {
    const onSubmit = vi.fn(async () => undefined);
    renderWithIntl(
      <CategoryForm category={dairy} nextOrder={2} onSubmit={onSubmit} onCancel={vi.fn()} />
    );
    const field = screen.getByLabelText<HTMLInputElement>('Название (ES)');
    expect(field.value).toBe('Lácteos de casa');
    expect(field.maxLength).toBe(120);
    fireEvent.change(field, { target: { value: 'Lácteos' } });
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]).toEqual([expect.objectContaining({ nameEs: 'Lácteos' }), '']);
  });
});

it('offers Spanish category names in the draft form', async () => {
  create = askToConfirm;
  show(modal, 'es');
  fireEvent.change(screen.getByLabelText(copy('es').addProduct.nameLabel), {
    target: { value: 'boniato' },
  });
  fireEvent.click(await screen.findByRole('button', { name: copy('es').shared.noSimilarCreate }));
  const field = await screen.findByLabelText(copy('es').createForm.categoryLabel);
  expect(await within(field).findByRole('option', { name: 'Lácteos de casa' })).toBeVisible();
});
