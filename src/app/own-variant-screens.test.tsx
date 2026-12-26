import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Suspense } from 'react';
import { act, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { messages } from '@/i18n/messages';
import type { ProductCard } from '@/lib/product-card';
import { ProductCardList } from '@/components/products/ProductCardList';
import { queryKeys } from '@/lib/query-keys';
import { FamilySwitchProvider } from '@/providers/FamilySwitch';
import { OwnVariantsSwitchProvider } from '@/providers/OwnVariantsSwitch';
import { renderWithIntl } from '@/test/intl';
import { cardVariant, productCard } from '@/test/product-cards';

// The screens of a person's own variant (AGE-1980, FR-10 to FR-13): the real page of a category over
// a recorded network. What the server decides is covered by its own tests.

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  search: new URLSearchParams(),
}));
const auth = vi.hoisted(() => ({ session: {} as { data: unknown; status: string } }));
vi.mock('next/navigation', () => {
  const router = { push: nav.push, replace: vi.fn(), refresh: nav.refresh };
  return {
    useRouter: () => router,
    usePathname: () => '/categories/fruits/products',
    useSearchParams: () => nav.search,
    useParams: () => ({ categoryId: 'fruits' }),
  };
});
vi.mock('next-auth/react', () => ({ useSession: () => auth.session }));

const { default: ProductsPage } = await import('./categories/[categoryId]/products/page');

const { ownVariants: t, shared, products: page, addProduct } = messages.ru.catalog;
const common = messages.ru.common;
const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{(\w+)\}/g, (_all, key: string) => values[key]);

const signedIn = (user: object) => ({
  data: { user: { id: 'u1', ...user } },
  status: 'authenticated',
});
const SESSIONS = {
  account: signedIn({ role: 'USER' }),
  admin: signedIn({ role: 'ADMIN' }),
  guest: signedIn({ role: 'USER', isGuest: true }),
  visitor: { data: null, status: 'unauthenticated' },
  loading: { data: undefined, status: 'loading' },
};

const category = {
  id: 'fruits',
  name: 'Фрукты',
  nameEn: 'Fruits',
  emoji: '',
  isCustom: false,
  imageUrl: null,
};
type Variant = { id: string; name: string; nameEn: string; isOwn: boolean };
const variant = (id: string, name: string, isOwn = true): Variant => ({
  id,
  name,
  nameEn: name,
  isOwn,
});
const product = (id: string, name: string, variants: Variant[] = [], isGlobal = true) => ({
  id,
  name,
  nameEn: name,
  isGlobal,
  isCustom: false,
  imageUrl: null,
  variants,
  category,
});

type Answer = Response | Promise<Response>;
const server = {
  products: [] as ReturnType<typeof product>[],
  favorites: [] as object[],
  requests: [] as { call: string; body: unknown }[],
  search: (_term: string): Answer => Response.json([]),
  /** The next answers to a save; without one the variant is saved. */
  saves: [] as (() => Answer)[],
  remove: (): Answer => Response.json({ success: true }),
};
const calls = (pattern: RegExp) => server.requests.filter(({ call }) => pattern.test(call));
const SAVE = /^(POST|PATCH) \/api\/products\/[^/]+\/variants/;
const choice = (canReject: boolean, ...cards: ProductCard[]) =>
  Response.json({ code: 'PRODUCT_CHOICE_REQUIRED', error: 'x', cards, canReject }, { status: 409 });

function answer(method: string, pathname: string, params: URLSearchParams, body: unknown): Answer {
  const parts = pathname.split('/');
  if (pathname === '/api/lists') {
    return Response.json([
      { id: 'l1', name: 'Дом', isActive: true, createdAt: '', _count: { items: 0 } },
    ]);
  }
  if (pathname === '/api/lists/l1/items') return Response.json({ createdItems: [{ id: 'i1' }] });
  if (pathname === '/api/products') return Response.json(server.products);
  if (pathname === '/api/categories') return Response.json([category]);
  if (pathname === '/api/search') return server.search(params.get('q') ?? '');
  if (pathname === '/api/favorites') return Response.json(server.favorites);
  if (parts[4] === 'variants') {
    const parent = server.products.find(({ id }) => id === parts[3]);
    if (method === 'DELETE') {
      return Promise.resolve(server.remove()).then((response) => {
        if (response.ok && parent) {
          parent.variants = parent.variants.filter(({ id }) => id !== parts[5]);
        }
        return response;
      });
    }
    const next = server.saves.shift();
    if (next) return next();
    const { name } = body as { name: string };
    const saved = variant(parts[5] ?? 'new', name);
    parent!.variants = [...parent!.variants.filter(({ id }) => id !== saved.id), saved];
    return Response.json({ variant: saved });
  }
  throw new Error(`Unexpected request: ${method} ${pathname}`);
}

let client: QueryClient;
type Show = { state?: keyof typeof SESSIONS; on?: boolean; family?: boolean };
async function show({ state = 'account', on = true, family = false }: Show = {}) {
  auth.session = SESSIONS[state];
  nav.search = new URLSearchParams(family ? 'familyListId=f1' : 'listId=l1');
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const shown = renderWithIntl(
    <QueryClientProvider client={client}>
      <FamilySwitchProvider enabled={false}>
        <OwnVariantsSwitchProvider enabled={on}>
          <Suspense fallback={null}>
            <ProductsPage />
          </Suspense>
        </OwnVariantsSwitchProvider>
      </FamilySwitchProvider>
    </QueryClientProvider>
  );
  if (state !== 'loading') await screen.findAllByTestId('product-card').catch(() => []);
  return shown;
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const dots = (name = 'Виноград') => fill(t.menuButton, { name });
const card = (name = 'Виноград') =>
  screen.getAllByTestId('product-card').find((one) => one.textContent?.includes(name))!;
const chip = (count: number) => fill(shared.variantsButton, { count: String(count) });
const field = () => screen.getByLabelText<HTMLInputElement>(t.nameLabel);
const type = (value: string) => fireEvent.change(field(), { target: { value } });
/** The button that saves, by any of its words. */
const save = () =>
  screen.findByRole('button', { name: new RegExp(`^(${t.create}|${t.notThis})$`) });
const openForm = () => {
  press(dots());
  press(t.addVariant);
};
async function saveName(name: string) {
  type(name);
  const submit = await save();
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
}

beforeEach(() => {
  Object.assign(server, {
    products: [
      product('grape', 'Виноград', [variant('red', 'Красный виноград', false)]),
      product('apple', 'Яблоко'),
    ],
    favorites: [],
    requests: [],
    search: () => Response.json([]),
    saves: [],
    remove: () => Response.json({ success: true }),
  });
  nav.push.mockReset();
  nav.refresh.mockReset();
  window.sessionStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      server.requests.push({ call: `${method} ${pathname}`, body });
      return answer(method, pathname, searchParams, body);
    })
  );
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hold = (target: HTMLElement, pointerType = 'touch') =>
  fireEvent.pointerDown(target, { pointerType, isPrimary: true, clientX: 50, clientY: 50 });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('who has the entries (FR-12, FR-15)', () => {
  it.each<[string, Show]>([
    ['the switch is off', { on: false }],
    ['a guest', { state: 'guest' }],
    ['a visitor', { state: 'visitor' }],
    ['a session that is not known yet', { state: 'loading' }],
    ['a family list', { family: true }],
  ])('none: %s', async (_name, options) => {
    await show(options);
    vi.useFakeTimers();
    for (const one of screen.queryAllByTestId('product-card')) {
      hold(one);
      await wait(1000);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: dots() })).toBeNull();
    const own = screen.queryByRole('button', { name: new RegExp(page.addOwn) });
    if (!own) return;
    fireEvent.click(own);
    expect(screen.getByRole('dialog', { name: addProduct.title })).toBeVisible();
    expect(screen.queryByRole('group', { name: t.kindLabel })).toBeNull();
  });
});

describe('the menu of a card (FR-11)', () => {
  it('opens by the button, gives the focus back, and leads to the form', async () => {
    await show();
    press(dots());
    const menu = screen.getByRole('dialog', { name: 'Виноград' });
    expect(within(menu).getByRole('button', { name: shared.addFavorite })).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button(dots())).toHaveFocus();

    openForm();
    expect(screen.getAllByRole('dialog')).toEqual([
      screen.getByRole('dialog', { name: t.addVariant }),
    ]);
    expect(within(screen.getByRole('dialog')).getByText('Виноград')).toBeVisible();
    expect(field()).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button(dots())).toHaveFocus();
  });

  it('stars the product and names the star by its state', async () => {
    await show();
    press(dots());
    server.favorites = [{ id: 'f', product: { id: 'grape' }, variant: null }];
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: shared.addFavorite })
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(calls(/^POST \/api\/favorites/)).toEqual([
        { call: 'POST /api/favorites', body: { productId: 'grape' } },
      ])
    );
    await screen.findByTitle(shared.removeFavorite);
    press(dots());
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: shared.removeFavorite })
    ).toBeVisible();
  });

  it('opens by a long press, which selects nothing and ends without a tap', async () => {
    await show();
    vi.useFakeTimers();
    hold(card());
    await wait(499);
    expect(screen.queryByRole('dialog')).toBeNull();
    await wait(1);
    expect(screen.getByRole('dialog', { name: 'Виноград' })).toBeVisible();
    const lift = createEvent.touchEnd(card());
    fireEvent(card(), lift);
    expect(lift.defaultPrevented).toBe(true);
    expect(card()).not.toHaveClass('ring-green-500');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(card()).toHaveFocus();
    // The next tap is an ordinary one.
    hold(card());
    fireEvent.pointerUp(card(), { pointerType: 'touch' });
    const tap = createEvent.touchEnd(card());
    fireEvent(card(), tap);
    expect(tap.defaultPrevented).toBe(false);
    fireEvent.click(card());
    expect(card()).toHaveClass('ring-green-500');
  });

  it.each<[string, (target: HTMLElement) => void]>([
    ['the finger moves', (target) => fireEvent.pointerMove(target, { clientX: 50, clientY: 62 })],
    ['the page scrolls', (target) => fireEvent.pointerCancel(target)],
    ['the finger is lifted', (target) => fireEvent.pointerUp(target)],
    [
      'a second finger comes',
      (target) => fireEvent.pointerDown(target, { pointerType: 'touch', isPrimary: false }),
    ],
  ])('stays closed when %s', async (_name, interrupt) => {
    await show();
    vi.useFakeTimers();
    hold(card());
    await wait(300);
    interrupt(card());
    await wait(1000);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is not for a mouse that is held', async () => {
    await show();
    vi.useFakeTimers();
    hold(card(), 'mouse');
    await wait(1000);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves no timer behind when the card goes', async () => {
    const { unmount } = await show();
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    hold(card());
    const at = set.mock.calls.findIndex(([, delay]) => delay === 500);
    const timer = set.mock.results[at].value;
    expect(clear).not.toHaveBeenCalledWith(timer);
    unmount();
    expect(clear).toHaveBeenCalledWith(timer);
  });

  it('stops the menu of the browser under a finger only', async () => {
    await show();
    const menuEvent = () => {
      const event = createEvent.contextMenu(card());
      fireEvent(card(), event);
      return event.defaultPrevented;
    };
    expect(menuEvent()).toBe(false);
    hold(card());
    expect(menuEvent()).toBe(true);
    fireEvent.pointerUp(card(), { pointerType: 'touch' });
    expect(menuEvent()).toBe(false);
  });
});

describe('from «Добавить товар» (FR-11)', () => {
  it('keeps the form of a new product first, and asks for the parent second', async () => {
    const apple = productCard('apple', 'Яблоко', 'Apple', 'words');
    server.search = () =>
      Response.json([
        {
          ...apple,
          id: 'grape',
          name: 'Виноград',
          nameEn: 'Grapes',
          matchedVariant: cardVariant('red', 'Красный', 'Red'),
        },
        { ...apple, id: 'grape', name: 'Виноград', nameEn: 'Grapes' },
        apple,
      ]);
    await show();
    const opener = button(new RegExp(page.addOwn));
    fireEvent.click(opener);
    const kinds = screen.getByRole('group', { name: t.kindLabel });
    expect(within(kinds).getByRole('button', { name: t.kindProduct })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByLabelText(addProduct.nameLabel)).toBeVisible();

    fireEvent.click(within(kinds).getByRole('button', { name: t.kindVariant }));
    expect(screen.getByLabelText(addProduct.nameLabel)).not.toBeVisible();
    fireEvent.change(screen.getByLabelText(t.parentLabel), { target: { value: 'вин' } });
    const found = await screen.findByRole('list', { name: t.parentChoose });
    // A found variant stands for its product, once.
    expect(
      within(found)
        .getAllByRole('button')
        .map((one) => one.textContent)
    ).toEqual([expect.stringMatching(/^Виноград(?!.*Красный)/), expect.stringMatching(/^Яблоко/)]);
    fireEvent.click(within(found).getAllByRole('button')[0]);
    expect(screen.getAllByRole('dialog')).toEqual([
      screen.getByRole('dialog', { name: t.addVariant }),
    ]);
    await saveName('Белый виноград');
    await screen.findByText(fill(t.created, { name: 'Белый виноград', product: 'Виноград' }));
    expect(calls(SAVE)[0].call).toBe('POST /api/products/grape/variants');
    press(t.done);
    expect(opener).toHaveFocus();
  });

  it('breaks the found names without a hyphen only in the windows of the own variants', async () => {
    const cards = [productCard('grape', 'Виноград', 'Grapes')];
    // Every other window: the import, the search, a new product.
    renderWithIntl(<ProductCardList cards={cards} label="Другое окно" onPick={vi.fn()} />);
    expect(screen.getByRole('list', { name: 'Другое окно' })).not.toHaveClass('hyphens-manual');

    server.search = () => Response.json(cards);
    await show();
    press(new RegExp(page.addOwn));
    press(t.kindVariant);
    fireEvent.change(screen.getByLabelText(t.parentLabel), { target: { value: 'вин' } });
    const parents = await screen.findByRole('list', { name: t.parentChoose });
    expect(parents).toHaveClass('hyphens-manual');
    fireEvent.click(within(parents).getByRole('button'));
    server.search = () => Response.json([productCard('white', 'Белый виноград', 'White grapes')]);
    type('Белый');
    expect(await screen.findByRole('list', { name: t.similar })).toHaveClass('hyphens-manual');
  });

  it('tells a failed search from an empty one', async () => {
    server.search = () => new Response(null, { status: 500 });
    await show();
    press(new RegExp(page.addOwn));
    press(t.kindVariant);
    fireEvent.change(screen.getByLabelText(t.parentLabel), { target: { value: 'вин' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(shared.searchFailed);
    expect(screen.queryByText(t.parentNone)).toBeNull();
    server.search = () => Response.json([]);
    press(shared.searchRetry);
    expect(await screen.findByText(t.parentNone)).toBeVisible();
  });
});

describe('the form (FR-10)', () => {
  it('saves, shows the variant without a reload, and adds it to the list once', async () => {
    await show();
    client.setQueryData(queryKeys.searchQuery('виноград', 'ru'), []);
    openForm();
    await saveName('  Белый виноград ');
    await screen.findByText(fill(t.created, { name: 'Белый виноград', product: 'Виноград' }));
    expect(calls(SAVE)).toEqual([
      {
        call: 'POST /api/products/grape/variants',
        body: { name: 'Белый виноград', confirmation: { name: 'Белый виноград', rejected: [] } },
      },
    ]);
    await waitFor(() => expect(screen.getByText(chip(2))).toBeInTheDocument());
    expect(client.getQueryState(queryKeys.searchQuery('виноград', 'ru'))?.isInvalidated).toBe(true);
    expect(button(t.addToList)).toHaveFocus();
    press(t.addToList);
    await screen.findByText(new RegExp(fill(t.added, { name: 'Виноград \\(Белый виноград\\)' })));
    expect(calls(/items$/).map(({ body }) => body)).toEqual([
      { items: [{ productId: 'grape', variantId: 'new' }] },
    ]);
    expect(screen.queryByRole('button', { name: t.addToList })).toBeNull();
  });

  it('makes one variant of a double press', async () => {
    let finish!: (response: Response) => void;
    server.saves = [() => new Promise((resolve) => (finish = resolve))];
    await show();
    openForm();
    type('Белый');
    const submit = await save();
    await waitFor(() => expect(submit).toBeEnabled());
    act(() => {
      submit.click();
      submit.click();
      fireEvent.submit(field().closest('form')!);
    });
    expect(calls(SAVE)).toHaveLength(1);
    // Nothing closes the window before the answer.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(field()).toHaveValue('Белый');
    await act(async () => finish(Response.json({ variant: variant('new', 'Белый') })));
    expect(calls(SAVE)).toHaveLength(1);
    expect(
      await screen.findByText(fill(t.created, { name: 'Белый', product: 'Виноград' }))
    ).toBeVisible();
  });

  it('offers a taken name and does not let it be saved', async () => {
    const own = {
      ...productCard('grape', 'Виноград', 'Grapes'),
      matchedVariant: cardVariant('w', 'Белый', 'White'),
    };
    server.saves = [() => choice(false, own)];
    await show();
    openForm();
    await saveName('Белый');
    expect(await screen.findByText(t.taken)).toBeVisible();
    expect(field()).toHaveValue('Белый');
    expect(screen.queryByRole('button', { name: t.notThis })).toBeNull();
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    fireEvent.submit(field().closest('form')!);
    expect(calls(SAVE)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /^Виноград \(Белый\)/ }));
    await waitFor(() =>
      expect(calls(/items$/)[0]?.body).toEqual({ items: [{ productId: 'grape', variantId: 'w' }] })
    );
  });

  it('knows a taken name from the hints, and an equal one of another product as similar', async () => {
    server.search = () => Response.json([productCard('white', 'Белый', 'White')]);
    await show();
    openForm();
    type('Белый');
    expect(await screen.findByText(t.taken)).toBeVisible();
    expect(screen.queryByRole('button', { name: t.create })).toBeNull();

    server.search = () =>
      Response.json([
        {
          ...productCard('bread', 'Хлеб', 'Bread'),
          matchedVariant: cardVariant('wb', 'Пшеничный', 'Wheat'),
        },
        // The parent itself is no similar card.
        productCard('grape', 'Виноград', 'Grapes', 'fuzzy'),
      ]);
    type('Пшеничный');
    expect(await screen.findByText(t.similar)).toBeVisible();
    const cards = screen.getByRole('list', { name: t.similar });
    expect(within(cards).getAllByRole('button')).toHaveLength(1);
    expect(button(t.notThis)).toBeEnabled();
  });

  it('rejects the cards it has shown, and shows a new one that has come since', async () => {
    const [a, b] = [
      productCard('a', 'Белый хлеб', 'White bread', 'words'),
      productCard('b', 'Белый чай', 'White tea', 'words'),
    ];
    server.search = () => Response.json([a]);
    server.saves = [() => choice(true, b, a)];
    await show();
    openForm();
    await saveName('Белый');
    expect(await screen.findByText(t.similarAgain)).toBeVisible();
    expect(screen.getByRole('button', { name: /^Белый чай/ })).toBeVisible();
    expect(field()).toHaveValue('Белый');
    press(t.notThis);
    await screen.findByText(fill(t.created, { name: 'Белый', product: 'Виноград' }));
    expect(calls(SAVE).map(({ body }) => (body as { confirmation: object }).confirmation)).toEqual([
      { name: 'Белый', rejected: ['a'] },
      { name: 'Белый', rejected: ['b', 'a'] },
    ]);
  });

  it('stays closed while the search has failed, and never says that nothing was found', async () => {
    server.search = () => new Response(null, { status: 500 });
    await show();
    openForm();
    type('Белый');
    expect(await screen.findByRole('alert')).toHaveTextContent(shared.searchFailed);
    expect(screen.queryByRole('button', { name: t.create })).toBeNull();
    fireEvent.submit(field().closest('form')!);
    expect(calls(SAVE)).toEqual([]);
    server.search = () => Response.json([]);
    press(shared.searchRetry);
    await waitFor(() => expect(button(t.create)).toBeEnabled());
  });

  it.each<[string, () => Answer, string]>([
    [
      '429',
      () => Response.json({ error: 'Слишком много попыток.' }, { status: 429 }),
      'Слишком много попыток.',
    ],
    [
      '503',
      () => Response.json({ code: 'variant_busy', error: 'Повторите.' }, { status: 503 }),
      'Повторите.',
    ],
    ['no network', () => Promise.reject(new TypeError('Failed to fetch')), t.noAnswer],
    ['an answer cut in the middle', () => new Response('{"variant":', { status: 200 }), t.noAnswer],
  ])('keeps the name after %s, and the same press then succeeds', async (_name, refuse, text) => {
    server.saves = [refuse];
    await show();
    openForm();
    await saveName('Белый');
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(field()).toHaveValue('Белый');
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    await waitFor(() => expect(button(t.create)).toBeEnabled());
    press(t.create);
    await screen.findByText(fill(t.created, { name: 'Белый', product: 'Виноград' }));
    expect(calls(SAVE)).toHaveLength(2);
  });

  it('says that the product has gone, and leaves the focus in a sensible place', async () => {
    server.saves = [() => Response.json({ error: 'x' }, { status: 404 })];
    await show();
    openForm();
    server.products = server.products.filter(({ id }) => id !== 'grape');
    await saveName('Белый');
    expect(await screen.findByRole('alert')).toHaveTextContent(t.gone);
    expect(field()).toHaveValue('Белый');
    await waitFor(() => expect(screen.queryAllByTestId('product-card')).toHaveLength(1));
    // Only now: a page of another deployment is loaded anew, and the name would go with it.
    expect(nav.refresh).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(button(new RegExp(page.addOwn))).toHaveFocus();
  });

  it('tells an administrator before the press who will see the variant', async () => {
    server.products.push(product('jam', 'Варенье', [], false));
    await show({ state: 'admin' });
    openForm();
    expect(screen.getByText(t.forEveryone)).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    press(dots('Варенье'));
    press(t.addVariant);
    expect(screen.getByText(t.onlyYou)).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    // The search does not say whose product it is.
    server.search = () => Response.json([productCard('apple', 'Яблоко', 'Apple')]);
    press(new RegExp(page.addOwn));
    press(t.kindVariant);
    fireEvent.change(screen.getByLabelText(t.parentLabel), { target: { value: 'ябл' } });
    const picker = within(screen.getByRole('dialog'));
    fireEvent.click(await picker.findByRole('button', { name: /^Яблоко/ }));
    expect(screen.getByText(t.forEveryoneIfShared)).toBeVisible();
  });
});

describe('an own variant in the menu of variants (FR-13)', () => {
  const rename = fill(t.renameNamed, { name: 'Белый' });
  const remove = fill(t.deleteNamed, { name: 'Белый' });
  beforeEach(() => {
    server.products[0].variants.push(variant('white', 'Белый'));
  });

  it('is renamed in the same form', async () => {
    server.search = () =>
      // The variant that is renamed is not in its own way.
      Response.json([
        {
          ...productCard('grape', 'Виноград', 'Grapes'),
          matchedVariant: cardVariant('white', 'Белый', 'Белый'),
        },
      ]);
    await show();
    press(chip(2));
    expect(
      screen.queryByRole('button', { name: /Красный.*Переименовать|Переименовать: Красный/ })
    ).toBeNull();
    press(rename);
    expect(screen.getByRole('dialog', { name: t.renameTitle })).toBeVisible();
    expect(field()).toHaveValue('Белый');
    expect(button(t.save)).toBeDisabled();
    type('Белый виноград');
    await waitFor(() => expect(button(t.save)).toBeEnabled());
    press(t.save);
    expect(await screen.findByText(fill(t.renamed, { name: 'Белый виноград' }))).toBeVisible();
    expect(calls(SAVE).map(({ call }) => call)).toEqual([
      'PATCH /api/products/grape/variants/white',
    ]);
    press(t.done);
    expect(button(chip(2))).toHaveFocus();
    press(chip(2));
    expect(
      await screen.findByRole('button', { name: fill(t.renameNamed, { name: 'Белый виноград' }) })
    ).toBeVisible();
  });

  it('is deleted after a question, and a chosen one leaves the plain product', async () => {
    server.products[0].variants.shift();
    await show();
    press(chip(1));
    fireEvent.click(screen.getByTestId('variant-card'));
    press(/^Белый$/);
    press(remove);
    const question = screen.getByRole('dialog', { name: t.deleteTitle });
    expect(question).toHaveTextContent(fill(t.deleteHint, { product: 'Виноград' }));
    client.setQueryData(queryKeys.list('l1'), {});
    server.remove = () => Response.json({ error: 'Повторите.' }, { status: 503 });
    fireEvent.click(within(question).getByRole('button', { name: common.delete }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Повторите.');
    server.remove = () => Response.json({ success: true });
    fireEvent.click(within(question).getByRole('button', { name: common.delete }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Its chip has gone with the last variant.
    expect(card()).toHaveFocus();
    expect(card()).toHaveClass('ring-green-500');
    expect(client.getQueryState(queryKeys.list('l1'))?.isInvalidated).toBe(true);
    press(messages.ru.catalog.selectionBar.add);
    await waitFor(() =>
      expect(calls(/items$/)[0]?.body).toEqual({ items: [{ productId: 'grape', variantId: null }] })
    );
  });

  it('takes a variant that is gone already for a deleted one', async () => {
    server.remove = () => Response.json({ error: 'x' }, { status: 404 });
    await show();
    server.products[0].variants.pop();
    press(chip(2));
    press(remove);
    press(common.delete);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(button(chip(1))).toHaveFocus();
  });

  it('can be bought and deleted but not renamed while the switch is off', async () => {
    await show({ on: false });
    press(chip(2));
    expect(screen.getAllByTestId('variant-card')).toHaveLength(2);
    expect(button(remove)).toBeVisible();
    expect(screen.queryByRole('button', { name: rename })).toBeNull();
  });
});
