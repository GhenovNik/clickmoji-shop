import '@testing-library/jest-dom/vitest';
import { StrictMode, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AccountPage from '@/app/account/page';
import AdminUsersPage from '@/app/admin/users/page';
import CategoriesPage from '@/app/categories/page';
import ProductsPage from '@/app/categories/[categoryId]/products/page';
import ListsPage from '@/app/lists/page';
import LoginPage from '@/app/login/page';
import DeleteAccountSheet from '@/components/account/DeleteAccountSheet';
import type { FamilyListView } from '@/lib/family/lists';
import type { FamilyView } from '@/lib/family/membership';
import { forgetInvitation, pendingInvitation } from '@/lib/family/pending-invitation';
import { invitationLink, invitationToken, MEMBERSHIP_HEADER } from '@/lib/family/protocol';
import { familyKeys } from '@/lib/query-keys';
import { FamilySwitchProvider } from '@/providers/FamilySwitch';
import { renderWithIntl } from '@/test/intl';
import FamilyListScreen from './FamilyListScreen';
import FamilyListsScreen from './FamilyListsScreen';
import FamilySheet from './FamilySheet';
import JoinFamilyScreen from './JoinFamilyScreen';

const auth = vi.hoisted(() => ({
  data: null as { user: { id: string; isGuest?: boolean } } | null,
  status: 'authenticated' as 'loading' | 'authenticated' | 'unauthenticated',
}));
const nav = vi.hoisted(() => ({
  router: { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() },
  search: new URLSearchParams(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  useParams: () => ({ categoryId: 'dairy' }),
  useSearchParams: () => nav.search,
  usePathname: () => '/',
}));
vi.mock('next-auth/react', () => ({
  useSession: () => auth,
  getProviders: async () => null,
  signOut: async () => undefined,
  signIn: async () => ({ error: null }),
}));

const TOKEN = 'a'.repeat(43);
const anna = { id: 'anna', name: 'Анна', image: null };
const boris = { id: 'boris', name: null, image: null };
const family = (id: string, more: Partial<FamilyView> = {}): FamilyView => ({
  id,
  name: `Семья ${id}`,
  membership: `${id}:1`,
  members: [
    { ...anna, me: true, organizer: true },
    { ...boris, me: false, organizer: false },
  ],
  invitationUntil: null,
  ...more,
});
const summary = {
  id: 'supper',
  name: 'На ужин',
  state: 'published' as const,
  createdAt: 1,
  completedAt: null,
  itemCount: 2,
  boughtCount: 0,
  author: anna,
  canDelete: true,
};
const item = (id: string, isPurchased = false) => ({
  id,
  isPurchased,
  note: null,
  product: {
    id: `product-${id}`,
    name: `Товар ${id}`,
    nameEn: null,
    nameEs: null,
    isCustom: false,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    category: null,
  },
  variant: null,
});
const list = (more: Partial<FamilyListView> = {}): FamilyListView => ({
  ...summary,
  items: [item('one'), item('two')],
  buyers: [],
  completedBy: null,
  ...more,
});

type Call = { method: string; path: string; body: Record<string, unknown>; membership?: string };
type Answer = unknown | Response | Promise<unknown>;
let answers: Record<string, (call: Call) => Answer>;
let calls: Call[];
const callsTo = (key: string) => calls.filter(({ method, path }) => `${method} ${path}` === key);
const refusal = (code: string, status: number, more = {}) =>
  Response.json({ error: 'refused', code, ...more }, { status });

beforeEach(() => {
  auth.data = { user: { id: 'anna' } };
  auth.status = 'authenticated';
  nav.search = new URLSearchParams();
  for (const spy of Object.values(nav.router)) spy.mockReset();
  forgetInvitation();
  window.history.replaceState(null, '', '/');
  calls = [];
  answers = {
    'GET /api/family': () => ({ family: family('A') }),
    'GET /api/lists': () => [{ id: 'mine', name: 'Мой', isActive: true, _count: { items: 1 } }],
    'GET /api/categories': () => [
      { id: 'dairy', name: 'Молочное', nameEn: 'Dairy', emoji: '', isCustom: false, order: 1 },
    ],
    'GET /api/favorites': () => [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        method: init.method ?? 'GET',
        path: url,
        body: init.body ? JSON.parse(String(init.body)) : {},
        membership: new Headers(init.headers).get(MEMBERSHIP_HEADER) ?? undefined,
      };
      calls.push(call);
      const answer = answers[`${call.method} ${url}`];
      if (!answer) throw new Error(`unexpected request ${call.method} ${url}`);
      const value = await answer(call);
      return value instanceof Response ? value : Response.json(value ?? { success: true });
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let client: QueryClient;
function show(ui: ReactElement, enabled = true) {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 300_000, retry: false } } });
  return renderWithIntl(
    <QueryClientProvider client={client}>
      <FamilySwitchProvider enabled={enabled}>{ui}</FamilySwitchProvider>
    </QueryClientProvider>
  );
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }));

const profile = {
  id: 'anna',
  name: 'Анна',
  email: 'a@example.com',
  image: null,
  isGuest: false,
  isOnlyAdmin: false,
  hasPassword: true,
  hasGoogle: false,
};

describe('the switch is off', () => {
  it.each([
    ['the account', <AccountPage key="1" />, 'Поделиться ClickMoji'],
    ['the lists', <ListsPage key="2" />, 'Мой'],
    ['the catalogue', <CategoriesPage key="3" />, 'Молочное'],
  ])('%s shows no trace of the family and asks nothing about it', async (_name, ui, known) => {
    answers['GET /api/account'] = () => ({ user: profile });
    const { container } = show(ui, false);
    expect(await screen.findByText(known)).toBeVisible();
    expect(container.textContent).not.toMatch(/семь/i);
    expect(calls.filter(({ path }) => path.startsWith('/api/family'))).toEqual([]);
  });

  it('has the row and the switch when it is on', async () => {
    answers['GET /api/account'] = () => ({ user: profile });
    show(<AccountPage />);
    expect(await screen.findByRole('button', { name: /Моя семья.*Участников: 2/ })).toBeVisible();
    show(<ListsPage />);
    expect(await screen.findByRole('link', { name: 'Семья' })).toHaveAttribute(
      'href',
      '/lists/family'
    );
  });

  it('takes the family part off an open page after the first refusal', async () => {
    answers['GET /api/account'] = () => ({ user: profile });
    show(<AccountPage />);
    await screen.findByRole('button', { name: /Моя семья.*2/ });
    answers['GET /api/family'] = () => refusal('FAMILY_OFF', 503);
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(screen.queryByRole('button', { name: /Моя семья/ })).toBeNull());
    expect(client.getQueriesData({ queryKey: familyKeys.data })).toEqual([]);
  });

  it('asks nothing for a guest', async () => {
    auth.data = { user: { id: 'guest', isGuest: true } };
    show(<ListsPage />);
    expect(await screen.findByText('Мой')).toBeVisible();
    expect(callsTo('GET /api/family')).toEqual([]);
  });
});

describe('a former family', () => {
  it('does not appear when its answer comes after the next family', async () => {
    let answerOfA = (_value: unknown) => {};
    answers['GET /api/family/lists'] = ({ membership }) =>
      membership === 'A:1'
        ? new Promise((resolve) => (answerOfA = resolve))
        : { lists: [{ ...summary, id: 'b', name: 'Список Б' }] };
    show(<FamilyListsScreen />);
    await waitFor(() => expect(callsTo('GET /api/family/lists')).toHaveLength(1));

    answers['GET /api/family'] = () => ({ family: family('B') });
    await act(() => client.invalidateQueries({ queryKey: familyKeys.mine }));
    expect(await screen.findByText('Список Б')).toBeVisible();
    await act(async () => answerOfA({ lists: [{ ...summary, name: 'Тайна семьи А' }] }));

    expect(screen.queryByText('Тайна семьи А')).toBeNull();
    expect(JSON.stringify(client.getQueriesData({ queryKey: familyKeys.all }))).not.toMatch(
      /Тайна|A:1/
    );
  });

  it('leaves the open list and the memory as soon as the server refuses', async () => {
    answers['GET /api/family/lists/supper'] = () => ({ list: list() });
    show(<FamilyListScreen listId="supper" />);
    expect(await screen.findByText('Товар one')).toBeVisible();

    answers['GET /api/family/lists/supper'] = () => refusal('FAMILY_NOT_FOUND', 404);
    answers['GET /api/family'] = () => ({ family: null });
    await act(() => client.invalidateQueries({ queryKey: familyKeys.data }));
    expect(await screen.findByText(/доступ к семье закрыт/)).toBeVisible();
    expect(screen.queryByText('Товар one')).toBeNull();
    await waitFor(() =>
      expect(JSON.stringify(client.getQueriesData({ queryKey: familyKeys.all }))).not.toMatch(
        /A:1|Товар|Семья/
      )
    );
  });
});

describe('the family sheet', () => {
  const open = () => show(<FamilySheet onClose={vi.fn()} />);

  it('creates a family and shows its members without an email', async () => {
    answers['GET /api/family'] = () => ({ family: null });
    open();
    await press('Создать семью');
    fireEvent.change(screen.getByLabelText('Название семьи'), { target: { value: 'Дом' } });
    answers['POST /api/family'] = answers['GET /api/family'] = () => ({ family: family('A') });
    await press('Создать семью');
    const rows = await screen.findAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Анна · выОрганизатор',
      'УчастникУчастник',
    ]);
    expect(callsTo('POST /api/family')[0].body).toEqual({ name: 'Дом' });
  });

  it('makes a link with the token in the fragment, and hides it once it is used', async () => {
    let current = family('A');
    answers['GET /api/family'] = () => ({ family: current });
    answers['POST /api/family/invitation'] = () => {
      current = { ...current, invitationUntil: Date.now() + 1000 };
      return { token: TOKEN, until: current.invitationUntil };
    };
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', Object.assign(navigator, { clipboard: { writeText } }));
    open();
    await press('Пригласить в семью');
    await press('Создать приглашение');
    expect(await screen.findByTitle('QR-код с приглашением в семью')).toBeInTheDocument();
    await press('Скопировать ссылку');
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/family/join#${TOKEN}`);

    current = { ...current, invitationUntil: null };
    await act(() => client.invalidateQueries());
    expect(await screen.findByRole('button', { name: 'Создать приглашение' })).toBeVisible();
    expect(screen.queryByTitle('QR-код с приглашением в семью')).toBeNull();
  });

  it('offers neither the invitation nor the removal to a member', async () => {
    const members = [
      { ...boris, me: false, organizer: true },
      { ...anna, me: true, organizer: false },
    ];
    answers['GET /api/family'] = () => ({ family: family('A', { members }) });
    open();
    expect(await screen.findByRole('button', { name: 'Выйти из семьи' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Пригласить|Удалить/ })).toBeNull();
  });

  it('names what leaving takes away and agrees to exactly that', async () => {
    const question = (endsFamily: boolean, consent: string) =>
      refusal('CONSENT_REQUIRED', 409, { consequences: { endsFamily }, consent });
    answers['POST /api/family/leave'] = () => question(false, 'first');
    open();
    await press('Выйти из семьи');
    expect(await screen.findByText(/Ваши черновики будут удалены/)).toBeVisible();

    // The other member left in the meantime: the old agreement is not enough any more.
    answers['POST /api/family/leave'] = ({ body }) =>
      body.consent === 'second' ? undefined : question(true, 'second');
    await press('Выйти из семьи');
    expect(await screen.findByText(/Семья, её списки и товары будут удалены/)).toBeVisible();
    answers['GET /api/family'] = () => ({ family: null });
    await press('Выйти и удалить семью');
    expect(await screen.findByRole('button', { name: 'Присоединиться' })).toBeVisible();
    expect(callsTo('POST /api/family/leave').map(({ body }) => body.consent)).toEqual([
      null,
      'first',
      'second',
    ]);
  });

  it('removes a member only after the question', async () => {
    answers['DELETE /api/family/members/boris'] = ({ body }) =>
      body.consent === 'yes'
        ? undefined
        : refusal('CONSENT_REQUIRED', 409, { consequences: { endsFamily: false }, consent: 'yes' });
    open();
    await press('Удалить из семьи: Участник');
    expect(await screen.findByText(/больше не увидит семейные списки/)).toBeVisible();
    await press('Удалить из семьи');
    await waitFor(() =>
      expect(callsTo('DELETE /api/family/members/boris').at(-1)?.body).toEqual({ consent: 'yes' })
    );
  });

  it.each(['https://example.com', `https://example.com/lists#${TOKEN}`, TOKEN, 'x'])(
    'sends nothing for %s, which is not an invitation',
    async (link) => {
      answers['GET /api/family'] = () => ({ family: null });
      open();
      await press('Присоединиться');
      fireEvent.change(screen.getByLabelText('Ссылка с приглашением'), { target: { value: link } });
      await press('Вступить в семью');
      expect(await screen.findByRole('alert')).toHaveTextContent('Это не ссылка с приглашением');
      expect(callsTo('POST /api/family/join')).toEqual([]);
    }
  );
});

describe('an opened invitation', () => {
  beforeEach(() => {
    answers['GET /api/family'] = () => ({ family: null });
    window.history.replaceState(null, '', `/family/join#${TOKEN}`);
  });

  it('is read back from its own link', () => {
    expect(invitationToken(invitationLink('https://a.example', TOKEN))).toBe(TOKEN);
  });

  it('is sent only by the press, and the address no longer shows it', async () => {
    show(
      <StrictMode>
        <JoinFamilyScreen />
      </StrictMode>
    );
    expect(await screen.findByRole('button', { name: 'Вступить в семью' })).toBeVisible();
    expect(window.location.href).not.toContain(TOKEN);
    expect(calls.every(({ method }) => method === 'GET')).toBe(true);

    answers['POST /api/family/join'] = () => ({ family: family('A') });
    await press('Вступить в семью');
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/lists/family'));
    expect(callsTo('POST /api/family/join').map(({ body }) => body)).toEqual([{ token: TOKEN }]);
    expect(pendingInvitation()).toBeNull();
  });

  it('survives the sign-in in the same tab', async () => {
    auth.data = null;
    auth.status = 'unauthenticated';
    const { unmount } = show(<JoinFamilyScreen />);
    expect(await screen.findByRole('link', { name: 'Войти' })).toHaveAttribute(
      'href',
      '/login?callbackUrl=%2Ffamily%2Fjoin'
    );
    expect(callsTo('GET /api/family')).toEqual([]);
    unmount();

    // The registration leads to the sign-in without an address.
    const { container } = show(<LoginPage />);
    fireEvent.change(container.querySelector('#email')!, { target: { value: 'a@example.com' } });
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/family/join'));
  });

  it('is not followed after a sign-in while the switch is off', async () => {
    show(<JoinFamilyScreen />).unmount();
    expect(pendingInvitation()).toBe(TOKEN);
    const { container } = show(<LoginPage />, false);
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/'));
  });

  it('says one thing about every invitation that does not work', async () => {
    answers['POST /api/family/join'] = () => refusal('INVITATION_INVALID', 410);
    show(<JoinFamilyScreen />);
    await press('Вступить в семью');
    expect(await screen.findByRole('alert')).toHaveTextContent('Приглашение больше не действует');
    expect(pendingInvitation()).toBeNull();
  });
});

describe('one family list', () => {
  const PATH = '/api/family/lists/supper';
  const pressed = (name: string) =>
    button(`Куплено: Товар ${name}`).getAttribute('aria-pressed') === 'true';

  it('shows the change of another member within 10 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let current = list();
    answers[`GET ${PATH}`] = () => ({ list: current });
    show(<FamilyListScreen listId="supper" />);
    await screen.findByText('Товар one');
    current = list({ items: [item('one', true), item('two')], boughtCount: 1 });
    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(pressed('one')).toBe(true);
    expect(screen.getByText('Куплено 1 из 2')).toBeVisible();
  });

  it('keeps the last press, and goes on asking afterwards', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let bought = false;
    const release: (() => void)[] = [];
    answers[`GET ${PATH}`] = () => ({ list: list({ items: [item('one', bought), item('two')] }) });
    answers[`PUT ${PATH}/items/one`] = ({ body }) =>
      new Promise((resolve) =>
        release.push(() => {
          bought = body.isPurchased as boolean;
          resolve(undefined);
        })
      );
    show(<FamilyListScreen listId="supper" />);
    await screen.findByText('Товар one');
    for (const expected of [true, false, true]) {
      fireEvent.click(button('Куплено: Товар one'));
      await waitFor(() => expect(pressed('one')).toBe(expected));
    }
    // No answer of the old state takes the mark back while the change is on its way.
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(pressed('one')).toBe(true);
    for (let sent = 1; sent <= 3; sent += 1) {
      await waitFor(() => expect(release).toHaveLength(sent));
      await act(async () => release[sent - 1]());
    }
    expect(callsTo(`PUT ${PATH}/items/one`).map(({ body }) => body.isPurchased)).toEqual([
      true,
      false,
      true,
    ]);
    const asked = callsTo(`GET ${PATH}`).length;
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(callsTo(`GET ${PATH}`).length).toBeGreaterThan(asked);
    expect(pressed('one')).toBe(true);
  });

  it('takes a refused mark back and says why', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    answers[`GET ${PATH}`] = () => ({ list: list() });
    answers[`PUT ${PATH}/items/one`] = () => refusal('LIST_COMPLETED', 409);
    show(<FamilyListScreen listId="supper" />);
    await screen.findByText('Товар one');
    fireEvent.click(button('Куплено: Товар one'));
    await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringMatching(/завершён/)));
    await waitFor(() => expect(pressed('one')).toBe(false));
  });

  it('asks before completing with how many are bought and by whom', async () => {
    const bought = {
      items: [item('one', true), item('two')],
      boughtCount: 1,
      buyers: [
        { ...boris, count: 1 },
        { id: null, name: null, image: null, count: 2 },
      ],
    };
    answers[`GET ${PATH}`] = () => ({ list: list(bought) });
    show(<FamilyListScreen listId="supper" />);
    const adding = { name: '+ Добавить товары' };
    expect(await screen.findByRole('link', adding)).toBeVisible();
    await press('Завершить');
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Куплено 1 из 2')).toBeVisible();
    expect(dialog.getByText('Участник: 1')).toBeVisible();
    expect(dialog.getByText('Удалённый аккаунт: 2')).toBeVisible();

    const completed = list({ ...bought, state: 'completed', completedAt: 2, completedBy: anna });
    answers[`GET ${PATH}`] = () => ({ list: completed });
    answers[`POST ${PATH}/complete`] = () => undefined;
    fireEvent.click(dialog.getByRole('button', { name: 'Завершить' }));
    expect(await screen.findByText('Завершил(а): Анна')).toBeVisible();

    // Read only: no search, no way to add, change, remove or mark.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('link', adding)).toBeNull();
    expect(screen.queryByRole('button', { name: /Удалить|заметк/i })).toBeNull();
    for (const mark of screen.getAllByRole('button', { name: /^Куплено: / }))
      expect(mark).toBeDisabled();
    answers[`POST ${PATH}/again`] = () => ({ id: 'next' });
    await press('Купить снова');
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/lists/family/next'));
  });

  it('finds only what the family search answers and offers no creation', async () => {
    answers[`GET ${PATH}`] = () => ({ list: list({ state: 'draft' }) });
    answers['GET /api/family/search?q=%D1%85&locale=ru'] = () => ({ products: [] });
    show(<FamilyListScreen listId="supper" />);
    expect(await screen.findByRole('button', { name: 'Опубликовать для семьи' })).toBeVisible();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'х' } });
    expect(await screen.findByText('В общем каталоге такого товара нет.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /AI|ИИ|Создать/ })).toBeNull();
    expect(calls.some(({ path }) => path.startsWith('/api/search'))).toBe(false);
  });
});

describe('the catalogue opened for a family list', () => {
  const milk = {
    id: 'milk',
    name: 'Молоко',
    nameEn: 'Milk',
    isCustom: false,
    isGlobal: true,
    imageUrl: null,
    variants: [],
    category: { id: 'dairy', name: 'Молочное', nameEn: 'Dairy', emoji: '', isCustom: false },
  };

  it('offers the shared products only and adds them to that list', async () => {
    nav.search = new URLSearchParams('familyListId=supper');
    answers['GET /api/products?categoryId=dairy'] = () => [
      milk,
      { ...milk, id: 'own', name: 'Моя тайна', isGlobal: false },
    ];
    answers['POST /api/family/lists/supper/items'] = () => ({ added: 1 });
    show(<ProductsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Молоко/ }));
    expect(screen.queryByText('Моя тайна')).toBeNull();
    expect(screen.queryByTitle(/избранн/i)).toBeNull();
    await press(/^Добавить/);
    await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/lists/family/supper'));
    const [added] = callsTo('POST /api/family/lists/supper/items');
    expect(added).toMatchObject({
      membership: 'A:1',
      body: { items: [{ productId: 'milk', variantId: null }] },
    });
  });

  it('keeps the target on the way to a category', async () => {
    nav.search = new URLSearchParams('familyListId=supper');
    show(<CategoriesPage />);
    const links = await screen.findAllByTestId('category-link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/categories/dairy/products?familyListId=supper',
    ]);
  });

  it('adds nothing to a personal list after the family lists were switched off', async () => {
    nav.search = new URLSearchParams('familyListId=supper');
    answers['GET /api/products?categoryId=dairy'] = () => [milk];
    answers['POST /api/family/lists/supper/items'] = () => refusal('FAMILY_OFF', 503);
    show(<ProductsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Молоко/ }));
    for (let presses = 1; presses <= 2; presses += 1) {
      await press(/^Добавить/);
      await waitFor(() =>
        expect(callsTo('POST /api/family/lists/supper/items')).toHaveLength(presses)
      );
    }
    expect(await screen.findByText('Семейные списки сейчас недоступны.')).toBeVisible();
    expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(2);
  });
});

describe('the deletion of an account of a member', () => {
  const question = (endsFamily: boolean, consent: string) =>
    refusal('CONSENT_REQUIRED', 409, { consequences: { endsFamily }, consent });

  it.each([true, false])('asks the person first, with the switch on: %s', async (enabled) => {
    answers['DELETE /api/account'] = () => question(false, 'first');
    const onDeleted = vi.fn();
    show(<DeleteAccountSheet hasPassword onClose={vi.fn()} onDeleted={onDeleted} />, enabled);
    fireEvent.change(document.querySelector('#deletePassword')!, { target: { value: 'secret' } });
    fireEvent.submit(document.querySelector('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Вы состоите в семье\. .*ваши черновики будут удалены/
    );
    expect(onDeleted).not.toHaveBeenCalled();

    answers['DELETE /api/account'] = ({ body }) =>
      body.familyConsent === 'second' ? undefined : question(true, 'second');
    await press('Подтвердить удаление');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/изменилась.*последний участник/)
    );
    expect(onDeleted).not.toHaveBeenCalled();
    await press('Подтвердить удаление');
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(callsTo('DELETE /api/account').map(({ body }) => body)).toEqual([
      { password: 'secret' },
      { password: 'secret', familyConsent: 'first' },
      { password: 'secret', familyConsent: 'second' },
    ]);
  });

  it('asks the administrator without a name of the family, and stops at a refusal', async () => {
    const user = { ...profile, id: 'boris', role: 'USER', createdAt: '2026-01-01T00:00:00Z' };
    answers['GET /api/users'] = () => [
      {
        ...user,
        updatedAt: user.createdAt,
        completedSessions: 0,
        _count: { lists: 1, favorites: 0 },
      },
    ];
    answers['DELETE /api/users/boris'] = ({ body }) =>
      body.familyConsent === 'yes' ? undefined : question(true, 'yes');
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    show(<AdminUsersPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: /Удалить/ }))[0]);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(confirm.mock.calls[1][0]).toMatch(/последний участник семьи/);
    expect(callsTo('DELETE /api/users/boris')).toHaveLength(1);

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getAllByRole('button', { name: /Удалить/ })[0]);
    await waitFor(() => expect(callsTo('DELETE /api/users/boris')).toHaveLength(3));
    expect(callsTo('DELETE /api/users/boris').at(-1)?.body).toEqual({ familyConsent: 'yes' });
    expect(alert).not.toHaveBeenCalled();
  });
});
