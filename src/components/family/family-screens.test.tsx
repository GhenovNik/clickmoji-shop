import '@testing-library/jest-dom/vitest';
import { StrictMode, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AccountPage from '@/app/account/page';
import AdminUsersPage from '@/app/admin/users/page';
import CategoriesPage from '@/app/categories/page';
import ProductsPage from '@/app/categories/[categoryId]/products/page';
import FavoritesPage from '@/app/categories/favorites/page';
import ListsPage from '@/app/lists/page';
import LoginPage from '@/app/login/page';
import DeleteAccountSheet from '@/components/account/DeleteAccountSheet';
import type { Locale } from '@/i18n/config';
import { photoPath } from '@/lib/avatars';
import type { FamilyJournalEntry } from '@/lib/family/journal';
import type { FamilyListView } from '@/lib/family/lists';
import type { FamilyView } from '@/lib/family/membership';
import type { FamilyNotice } from '@/lib/family/notifications';
import { forgetInvitation, pendingInvitation } from '@/lib/family/pending-invitation';
import { invitationLink, invitationToken, MEMBERSHIP_HEADER } from '@/lib/family/protocol';
import { adoptFamily } from '@/hooks/family/useFamily';
import { LOCALIZED_API_ERROR_HEADER, LOCALIZED_API_ERROR_VALUE } from '@/lib/api-error-source';
import { familyKeys, queryKeys } from '@/lib/query-keys';
import { FamilySwitchProvider } from '@/providers/FamilySwitch';
import { useLists } from '@/store/lists';
import { renderWithIntl } from '@/test/intl';
import { productCard } from '@/test/product-cards';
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
  assignee: null,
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
let unanswered: Set<Call>;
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
  // A new set for each test: a request that outlives its test does not count in the next one.
  const waiting = (unanswered = new Set<Call>());
  answers = {
    'GET /api/family': () => ({ family: family('A') }),
    'GET /api/family/journal': () => ({ entries: [], older: null }),
    'GET /api/family/notifications': () => ({ notifications: [], unread: 0 }),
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
      waiting.add(call);
      try {
        const value = await answer(call);
        return value instanceof Response ? value : Response.json(value ?? { success: true });
      } finally {
        waiting.delete(call);
      }
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let client: QueryClient;
function show(ui: ReactElement, enabled = true, locale: Locale = 'ru') {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 300_000, retry: false } } });
  return renderWithIntl(
    <QueryClientProvider client={client}>
      <FamilySwitchProvider enabled={enabled}>{ui}</FamilySwitchProvider>
    </QueryClientProvider>,
    { locale }
  );
}
/** Every request has its answer, the answers are on the screen, and they asked for nothing more. */
async function allAnswered() {
  let seen;
  do {
    seen = calls.length;
    await waitFor(() => expect([unanswered.size, client.isFetching()]).toEqual([0, 0]));
    // The screen takes an answer a task later, and only then may ask the next question.
    await act(() => new Promise((resolve) => setTimeout(resolve)));
  } while (seen !== calls.length || unanswered.size > 0);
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

  // KB#3593 N2.
  it('drops the whole memory of the family, and a late answer brings nothing back', async () => {
    let answerRead = (_value: unknown) => {};
    let answerChange = (_value: unknown) => {};
    show(<ListsPage />);
    await screen.findByRole('link', { name: 'Семья' });
    client.setQueryData(familyKeys.list('A:1', 'supper'), list());
    const reading = client
      .fetchQuery({
        queryKey: familyKeys.lists('A:1'),
        queryFn: () => new Promise((resolve) => (answerRead = resolve)),
      })
      .catch(() => 'cancelled');
    const changing = new Promise((resolve) => (answerChange = resolve)).then(() =>
      adoptFamily(client, family('B'))
    );
    const kept = () => client.getQueriesData({ queryKey: familyKeys.all });
    expect(client.getQueryData(familyKeys.mine)).toMatchObject({ membership: 'A:1' });

    answers['GET /api/family'] = () => refusal('FAMILY_OFF', 503);
    await act(() => client.invalidateQueries({ queryKey: familyKeys.mine }));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Семья' })).toBeNull());
    // The link leaves with the render, the memory is emptied by an effect after it.
    await waitFor(() => expect(kept().filter(([, data]) => data !== undefined)).toEqual([]));

    await act(async () => {
      answerRead([summary]);
      answerChange(undefined);
      await Promise.all([reading, changing]);
    });
    await allAnswered();
    expect(kept().filter(([, data]) => data !== undefined)).toEqual([]);
    expect(screen.queryByRole('link', { name: 'Семья' })).toBeNull();
    // The personal lists stay where they are, on the screen and in the memory.
    expect(screen.getByText('Мой')).toBeVisible();
    expect(client.getQueryData(queryKeys.lists())).toHaveLength(1);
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

describe('the journal in the family sheet', () => {
  const me = { ...anna, me: true };
  const maria = { id: 'maria', name: 'Мария', image: photoPath('m'.repeat(43)), me: false };
  const gone = { id: null, name: null, image: null, me: false };
  const milk = { name: 'Молоко', nameEn: 'Milk', nameEs: 'Leche' };
  /** This long ago in whole days of the reader, at 12:35 there. */
  const daysAgo = (days: number) => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12, 35).getTime();
  };
  let next = 0;
  const event = (
    type: FamilyJournalEntry['type'],
    actor: FamilyJournalEntry['actor'],
    more: Partial<FamilyJournalEntry> = {}
  ): FamilyJournalEntry => ({
    id: `e${(next += 1)}`,
    type,
    at: daysAgo(0),
    actor,
    subject: null,
    listName: null,
    product: null,
    bought: null,
    ...more,
  });
  const journal = (entries: FamilyJournalEntry[], older: string | null = null) => {
    answers['GET /api/family/journal'] = () => ({ entries, older });
  };
  const open = (locale?: Locale) => show(<FamilySheet onClose={vi.fn()} />, true, locale);
  const section = (name = 'Журнал семьи') => screen.findByRole('region', { name });
  const rows = async (name?: string) =>
    within(await section(name))
      .getAllByRole('listitem')
      .map((row) => row.textContent);

  it('tells who, what and when without guessing a gender', async () => {
    const listName = 'На ужин';
    journal([
      event('list_completed', maria, { listName, bought: { count: 6, total: 7 } }),
      event('list_completed', me, { listName }),
      event('item_bought', maria, { listName, product: milk }),
      event('item_bought', me, { listName, product: milk }),
      event('item_unmarked', maria, { listName, product: milk }),
      event('item_added', gone, { listName, product: milk }),
      event('item_removed', { ...maria, name: null }, { listName, product: milk }),
      event('list_published', me, { listName }),
      event('list_deleted', maria, { listName }),
      event('member_removed', me, { subject: maria }),
      event('member_removed', maria, { subject: me }),
      event('member_left', null, { subject: maria }),
      event('member_joined', maria),
      event('member_account_deleted', null),
      event('unknown', null),
      event('family_created', me),
    ]);
    open();
    expect(await rows()).toEqual([
      'Мария: покупки завершены«На ужин» · Куплено 6 из 7 · 12:35',
      'Вы завершили покупки«На ужин» · 12:35',
      'Мария: куплено «Молоко»«На ужин» · 12:35',
      'Вы купили «Молоко»«На ужин» · 12:35',
      'Мария: снята отметка о покупке «Молоко»«На ужин» · 12:35',
      'Удалённый аккаунт: добавлено «Молоко»«На ужин» · 12:35',
      'Участник: убрано «Молоко»«На ужин» · 12:35',
      'Вы опубликовали список«На ужин» · 12:35',
      'Мария: список удалён«На ужин» · 12:35',
      'Вы удалили участника из семьиМария · 12:35',
      'Мария: участник удалён из семьиВы · 12:35',
      'Мария больше не в семье12:35',
      'Мария теперь в семье12:35',
      'Аккаунт участника удалён12:35',
      'Другое действие в семье12:35',
      'Вы создали семью12:35',
    ]);
  });

  it.each([
    ['en', 'Family journal', 'You bought “Milk”“Supper” · 12:35 PM', 'Today'],
    ['es', 'Diario de la familia', 'Compraste «Leche»«Supper» · 12:35', 'Hoy'],
  ] as const)(
    'names the product in the language of the screen: %s',
    async (locale, name, row, day) => {
      journal([event('item_bought', me, { listName: 'Supper', product: milk })]);
      open(locale);
      expect((await rows(name)).map((text) => text?.replace(/\s/g, ' '))).toEqual([row]);
      expect(screen.getByRole('heading', { name: day })).toBeVisible();
    }
  );

  it('puts the days of the reader above the rows, after the present content', async () => {
    const old = new Date(2024, 11, 24, 0, 5).getTime();
    journal([
      event('member_joined', maria),
      event('member_joined', maria, { at: daysAgo(1) }),
      event('member_joined', maria, { at: old }),
      event('family_created', me, { at: old - 10 * 60_000 }),
    ]);
    open();
    const shown = await section();
    expect(
      within(shown)
        .getAllByRole('heading')
        .map((node) => node.textContent)
    ).toEqual(['Сегодня', 'Вчера', '24 декабря 2024 г.', '23 декабря 2024 г.']);
    const leave = button('Выйти из семьи');
    expect(leave.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the photo of a member, and the character when it does not load', async () => {
    journal([event('member_joined', maria)]);
    open();
    const picture = (await section()).querySelector('img')!;
    expect(picture.src).toContain(maria.image);
    fireEvent.error(picture);
    expect((await section()).querySelector('img')?.getAttribute('src')).toMatch(
      /\/avatars\/\w+\.webp$/
    );
  });

  it('reads older pages by the button only, each event once, and goes on from there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const [a, b, c, d] = [milk, milk, milk, milk].map((product, index) =>
      event('item_bought', me, { product, listName: `Список ${index}` })
    );
    journal([b, c], '2_c');
    answers['GET /api/family/journal?before=2_c'] = () => ({ entries: [d], older: null });
    open();
    expect(await rows()).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(calls.filter(({ path }) => path.includes('before='))).toEqual([]);

    await press('Показать более ранние');
    await waitFor(async () => expect(await rows()).toHaveLength(3));
    expect(screen.queryByRole('button', { name: 'Показать более ранние' })).toBeNull();
    expect(document.activeElement).toHaveTextContent('Список 3');

    // A new event moves the end of the first page; every page is read again from its new place.
    journal([a, b], '3_b');
    answers['GET /api/family/journal?before=3_b'] = () => ({ entries: [c, d], older: null });
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect((await rows()).map((row) => row?.match(/Список \d/)?.[0])).toEqual([
      'Список 0',
      'Список 1',
      'Список 2',
      'Список 3',
    ]);
    expect(callsTo('GET /api/family/journal')[0].membership).toBe('A:1');
  });

  it('says that older ones were not read, and keeps what is there', async () => {
    journal([event('family_created', me)], '1_a');
    answers['GET /api/family/journal?before=1_a'] = () => refusal('INVALID_REQUEST', 400);
    open();
    await press('Показать более ранние');
    expect(await screen.findByRole('alert')).toHaveTextContent('Проверьте введённые данные');
    expect(await rows()).toHaveLength(1);
    expect(button('Показать более ранние')).toBeEnabled();
  });

  it('offers another try when the first page fails, and the members stay', async () => {
    answers['GET /api/family/journal'] = () => refusal('INVALID_REQUEST', 400);
    open();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByText('Анна · вы')).toBeVisible();
    journal([event('family_created', me)]);
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
    expect(await rows()).toHaveLength(1);
  });

  it('is hidden and forgotten when the server refuses the membership', async () => {
    journal([event('member_joined', maria)]);
    open();
    expect(await rows()).toHaveLength(1);
    answers['GET /api/family/journal'] = () => refusal('FAMILY_NOT_FOUND', 404);
    answers['GET /api/family'] = () => new Promise(() => {});
    await act(() => client.invalidateQueries({ queryKey: familyKeys.data }));
    await waitFor(() => expect(screen.queryByText(/Мария/)).toBeNull());
    expect(document.querySelector('img[src*="/api/account/photo/"]')).toBeNull();
    expect(JSON.stringify(client.getQueriesData({ queryKey: familyKeys.all }))).not.toMatch(
      /Мария|photo/
    );
  });
});

describe('the notifications of the family', () => {
  const READ = '/api/family/notifications/read';
  const maria = { id: 'maria', name: 'Мария', image: null };
  const notice = (id: string, more: Partial<FamilyNotice> = {}): FamilyNotice => ({
    id,
    event: 'list_published',
    at: new Date(2026, 11, 24, 12, 35).getTime(),
    unread: true,
    list: { id: `list-${id}`, name: 'На ужин' },
    actor: maria,
    assignee: null,
    bought: null,
    buyers: [],
    ...more,
  });
  let stored: FamilyNotice[];
  /** Puts the pictures of these rows on the screen; jsdom has no layout. */
  let appear: (...ids: string[]) => Promise<void>;
  beforeEach(() => {
    stored = [];
    answers['GET /api/family/notifications'] = () => ({
      notifications: stored,
      unread: stored.filter(({ unread }) => unread).length,
    });
    answers[`POST ${READ}`] = ({ body }) => {
      const ids = body.ids as string[];
      stored = stored.map((one) => (ids.includes(one.id) ? { ...one, unread: false } : one));
    };
    const watching = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe = (node: Element) => void watching.set(node, this.callback);
        disconnect = () => watching.clear();
      }
    );
    appear = async (...ids) => {
      const entries = [...watching].map(([target, callback]) => {
        const inside = ids.includes((target as HTMLElement).dataset.notification!);
        return { callback, entry: { target, intersectionRatio: inside ? 1 : 0 } };
      });
      const [{ callback }] = entries;
      await act(async () =>
        callback(
          entries.map(({ entry }) => entry as IntersectionObserverEntry),
          {} as IntersectionObserver
        )
      );
    };
  });
  const open = (locale?: Locale) => show(<FamilySheet onClose={vi.fn()} />, true, locale);
  const rows = async (name = 'Уведомления') =>
    within(await screen.findByRole('region', { name })).getAllByRole('link');
  const marked = () => callsTo(`POST ${READ}`).map(({ body }) => body.ids);

  it('stand in the row of the account as a number of their own, only when there are any', async () => {
    answers['GET /api/account'] = () => ({ user: profile });
    stored = [notice('a'), notice('b'), notice('c')];
    show(<AccountPage />);
    const row = await screen.findByRole('button', {
      name: /Моя семья.*Новых уведомлений: 3.*Участников: 2/,
    });
    expect(callsTo('GET /api/family/notifications')[0].membership).toBe('A:1');
    // The number on the page alone is not seeing them.
    expect(marked()).toEqual([]);
    stored = stored.map((one) => ({ ...one, unread: false }));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(row).not.toHaveTextContent('Новых уведомлений'));
    expect(row).toHaveTextContent('Участников: 2');
  });

  it('ask nothing for a person without a family', async () => {
    answers['GET /api/account'] = () => ({ user: profile });
    answers['GET /api/family'] = () => ({ family: null });
    show(<AccountPage />);
    await screen.findByRole('button', { name: /Моя семья/ });
    await allAnswered();
    expect(callsTo('GET /api/family/notifications')).toEqual([]);
  });

  it.each([
    [
      'ru',
      'Уведомления',
      'Мария: покупки завершены«На ужин» · Куплено 6 из 7 · Мария: 4 · Вы: 2 · 24 декабря в 12:35',
      'Мария: список опубликован«На ужин» · Покупатель: вы · 24 декабря в 12:35',
    ],
    [
      'en',
      'Notifications',
      'Мария completed the shopping“На ужин” · Bought 6 of 7 · Мария: 4 · You: 2 · December 24 at 12:35 PM',
      'Мария published a list“На ужин” · Buyer: you · December 24 at 12:35 PM',
    ],
    [
      'es',
      'Avisos',
      'Мария terminó la compra«На ужин» · Comprado: 6 de 7 · Мария: 4 · Tú: 2 · 24 de diciembre a las 12:35',
      'Мария publicó una lista«На ужин» · Quién compra: tú · 24 de diciembre a las 12:35',
    ],
  ] as const)('tell what happened and lead to the list: %s', async (locale, title, done, made) => {
    const me = { ...anna, me: true };
    stored = [
      notice('done', {
        event: 'list_completed',
        bought: { count: 6, total: 7 },
        buyers: [
          { ...maria, me: false, count: 4 },
          { ...me, count: 2 },
        ],
      }),
      notice('made', { assignee: me }),
      notice('gone', { actor: { id: null, name: null, image: null } }),
    ];
    open(locale);
    const [first, second, third] = await rows(title);
    const text = (node: HTMLElement) => node.textContent?.replace(/\s/g, ' ');
    expect([text(first), text(second)]).toEqual([done, made]);
    if (locale === 'ru') expect(text(third)).toMatch(/^Удалённый аккаунт: список опубликован/);
    // No line about a buyer when the list is for everybody.
    expect(text(third)).not.toMatch(/Покупатель|Buyer|Quién/);
    expect(first).toHaveAttribute('href', '/lists/family/list-done');
    // At the top of the sheet: before the members.
    const members = document.querySelector('#family-members')!;
    expect(first.compareDocumentPosition(members) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('are read when they were on the screen, each once, and stay there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stored = [notice('a'), notice('b'), notice('old', { unread: false })];
    open();
    expect(await rows()).toHaveLength(3);
    expect(marked()).toEqual([]);
    await appear('a', 'old');
    await waitFor(() => expect(marked()).toEqual([['a']]));
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(marked()).toEqual([['a']]);
    expect(await rows()).toHaveLength(3);

    // One that comes later is not read before it is seen.
    stored = [notice('new'), ...stored];
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(await rows()).toHaveLength(4);
    expect(marked()).toEqual([['a']]);
    await appear('new', 'b');
    await waitFor(() => expect(marked()).toEqual([['a'], ['new', 'b']]));
  });

  it('stay with their number when the marking fails, and it is tried again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const works = answers[`POST ${READ}`];
    answers[`POST ${READ}`] = () => refusal('FAMILY_FAILED', 500);
    stored = [notice('a')];
    open();
    await rows();
    await appear('a');
    await waitFor(() => expect(marked()).toEqual([['a']]));
    expect(await rows()).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(client.getQueryData(familyKeys.notifications('A:1'))).toMatchObject({ unread: 1 });
    answers[`POST ${READ}`] = works;
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await waitFor(() =>
      expect(client.getQueryData(familyKeys.notifications('A:1'))).toMatchObject({ unread: 0 })
    );
    expect(await rows()).toHaveLength(1);
  });

  it('offer another try when they cannot be read, and say nothing false', async () => {
    answers['GET /api/family/notifications'] = () => refusal('INVALID_REQUEST', 400);
    open();
    const alert = await screen.findByRole('alert');
    expect(screen.getByText('Анна · вы')).toBeVisible();
    stored = [notice('a')];
    answers['GET /api/family/notifications'] = () => ({ notifications: stored, unread: 1 });
    fireEvent.click(within(alert).getByRole('button'));
    expect(await rows()).toHaveLength(1);
  });

  it.each(['GET /api/family/notifications', `POST ${READ}`])(
    'are hidden and forgotten when %s refuses the membership',
    async (key) => {
      stored = [notice('a')];
      open();
      await rows();
      answers[key] = () => refusal('FAMILY_NOT_FOUND', 404);
      answers['GET /api/family'] = () => new Promise(() => {});
      if (key.startsWith('POST')) await appear('a');
      else await act(() => client.invalidateQueries({ queryKey: familyKeys.data }));
      await waitFor(() => expect(screen.queryByText(/Мария/)).toBeNull());
      expect(JSON.stringify(client.getQueriesData({ queryKey: familyKeys.all }))).not.toMatch(
        /Мария/
      );
    }
  );
});

describe('the choice of an avatar', () => {
  const NOTE = 'В семье рядом с вашими действиями будут видны имя и аватар.';
  const openChoice = async (enabled = true) => {
    answers['GET /api/account'] = () => ({ user: profile });
    show(<AccountPage />, enabled);
    await press('Изменить аватар');
    expect(await screen.findByRole('button', { name: 'Выбрать своё фото' })).toBeVisible();
  };

  it('tells a member that the family sees the name and the picture', async () => {
    await openChoice();
    expect(await screen.findByText(NOTE)).toBeVisible();
  });

  it('says nothing of it to a person without a family', async () => {
    answers['GET /api/family'] = () => ({ family: null });
    await openChoice();
    await waitFor(() => expect(client.getQueryData(familyKeys.mine)).toBeNull());
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('says and asks nothing while the switch is off', async () => {
    await openChoice(false);
    expect(screen.queryByText(NOTE)).toBeNull();
    expect(calls.filter(({ path }) => path.startsWith('/api/family'))).toEqual([]);
  });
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

  describe('is published', () => {
    const PUBLISH = `POST ${PATH}/publish`;
    const third = { id: 'carl', name: 'Карл', image: null, me: false, organizer: false };
    const three = family('A', { members: [...family('A').members, third] });
    const option = (name: string) => screen.getByRole('radio', { name });
    const openWindow = async () => {
      show(<FamilyListScreen listId="supper" />);
      await press('Опубликовать для семьи');
      return within(await screen.findByRole('dialog', { name: 'Кто купит?' }));
    };
    beforeEach(() => {
      let current = list({ state: 'draft' });
      answers['GET /api/family'] = () => ({ family: three });
      answers[`GET ${PATH}`] = () => ({ list: current });
      answers[PUBLISH] = ({ body }) => {
        const assignee = three.members.find(({ id }) => id === body.assigneeId);
        current = list({ assignee: assignee ?? null });
      };
    });

    it('for the whole family by one press in the window', async () => {
      const dialog = await openWindow();
      expect(
        dialog.getAllByRole('radio').map((node) => node.closest('label')?.textContent)
      ).toEqual(['Вся семья', 'Анна · вы', 'Участник', 'Карл']);
      expect(option('Вся семья')).toBeChecked();
      expect(callsTo(PUBLISH)).toEqual([]);
      fireEvent.click(dialog.getByRole('button', { name: 'Опубликовать для семьи' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(callsTo(PUBLISH).map(({ body }) => body)).toEqual([{ assigneeId: null }]);
      expect(await screen.findByRole('button', { name: 'Завершить' })).toBeVisible();
      expect(screen.queryByText(/Покупатель/)).toBeNull();
    });

    it.each([
      ['Карл', 'carl', 'Покупатель: Карл'],
      ['Анна · вы', 'anna', 'Покупатель: вы'],
    ])('for %s, who is then on the list', async (name, id, line) => {
      const dialog = await openWindow();
      fireEvent.click(option(name));
      expect(option(name)).toBeChecked();
      expect(option('Вся семья')).not.toBeChecked();
      fireEvent.click(dialog.getByRole('button', { name: 'Опубликовать для семьи' }));
      expect(await screen.findByText(line)).toBeVisible();
      expect(callsTo(PUBLISH).map(({ body }) => body)).toEqual([{ assigneeId: id }]);
    });

    it('not at all when the window is closed', async () => {
      const dialog = await openWindow();
      fireEvent.click(dialog.getByRole('button', { name: 'Отмена' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(callsTo(PUBLISH)).toEqual([]);
    });

    it('at once when there is nobody else to choose', async () => {
      answers['GET /api/family'] = () => ({
        family: family('A', { members: [{ ...anna, me: true, organizer: true }] }),
      });
      show(<FamilyListScreen listId="supper" />);
      await press('Опубликовать для семьи');
      expect(await screen.findByRole('button', { name: 'Завершить' })).toBeVisible();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(callsTo(PUBLISH).map(({ body }) => body)).toEqual([{ assigneeId: null }]);
    });

    it('not for a person who has left: the window stays with the present members', async () => {
      const works = answers[PUBLISH];
      const dialog = await openWindow();
      fireEvent.click(option('Карл'));
      answers[PUBLISH] = () => refusal('BUYER_NOT_FOUND', 404);
      answers['GET /api/family'] = () => ({ family: family('A') });
      const submit = dialog.getByRole('button', { name: 'Опубликовать для семьи' });
      fireEvent.click(submit);
      expect(await dialog.findByRole('alert')).toHaveTextContent('Этого человека нет в семье');
      expect(screen.queryByRole('radio', { name: 'Карл' })).toBeNull();
      // Nobody is chosen instead, so the next press does not go to the whole family by itself.
      for (const radio of dialog.getAllByRole('radio')) expect(radio).not.toBeChecked();
      expect(submit).toBeDisabled();
      expect(callsTo(PUBLISH)).toHaveLength(1);

      answers[PUBLISH] = works;
      fireEvent.click(option('Вся семья'));
      expect(dialog.queryByRole('alert')).toBeNull();
      fireEvent.click(submit);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(callsTo(PUBLISH).at(-1)?.body).toEqual({ assigneeId: null });
    });

    it('with members who left while the window is open taken out of it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const dialog = await openWindow();
      answers['GET /api/family'] = () => ({ family: family('A') });
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(screen.queryByRole('radio', { name: 'Карл' })).toBeNull();
      expect(option('Вся семья')).toBeChecked();
      expect(dialog.getByRole('button', { name: 'Опубликовать для семьи' })).toBeEnabled();
    });
  });

  it('names the buyer on its card among the lists, and only a chosen one', async () => {
    answers['GET /api/family/lists'] = () => ({
      lists: [
        { ...summary, name: 'Для Бориса', assignee: { ...boris, name: 'Борис', me: false } },
        { ...summary, id: 'all', name: 'Для всех' },
      ],
    });
    show(<FamilyListsScreen />);
    expect(
      await screen.findByRole('link', { name: /Для Бориса.*Покупатель: Борис/ })
    ).toBeVisible();
    expect(screen.getByRole('link', { name: /Для всех/ })).not.toHaveTextContent('Покупатель');
  });

  it('finds only what the family search answers', async () => {
    answers[`GET ${PATH}`] = () => ({ list: list({ state: 'draft' }) });
    answers['GET /api/family/search?q=%D1%85&locale=ru'] = () => ({ products: [] });
    show(<FamilyListScreen listId="supper" />);
    expect(await screen.findByRole('button', { name: 'Опубликовать для семьи' })).toBeVisible();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'х' } });
    expect(await screen.findByText(NOTHING)).toBeVisible();
    expect(calls.some(({ path }) => path.startsWith('/api/search'))).toBe(false);
  });
});

const NOTHING = 'Такого товара нет ни в общем каталоге, ни в каталоге семьи.';

describe('a product of the family', () => {
  const SEARCH = (term: string) => `GET /api/family/search?q=${encodeURIComponent(term)}&locale=ru`;
  const CREATE = 'POST /api/family/lists/supper/products';
  const ITEMS = 'POST /api/family/lists/supper/items';
  const DELETE = 'DELETE /api/family/products/jam';
  const draft = { nameRu: 'Варенье', nameEn: 'Jam', categoryId: 'dairy' };
  const offer = { scope: 'scope-1', available: true, reason: null };
  const jam = productCard('jam', 'Варенье', 'Jam', 'words', { ofFamily: true });
  const NOTE = 'Товар будет сохранён в каталоге вашей семьи. Его увидят только участники семьи.';
  const trash = () => screen.findByRole('button', { name: 'Удалить товар семьи: Варенье' });
  const type = (value: string) =>
    fireEvent.change(screen.getByRole('textbox', { name: 'Найти товар в каталоге' }), {
      target: { value },
    });

  beforeEach(() => {
    answers['GET /api/family/lists/supper'] = () => ({ list: list() });
    answers[ITEMS] = () => ({ added: 1 });
    answers[SEARCH('Варенье')] = () => ({ products: [] });
    answers[CREATE] = ({ body }) =>
      body.draft
        ? { product: { id: 'jam', name: 'Варенье', nameEn: 'Jam' }, emojiOffer: offer }
        : Response.json(
            { code: 'PRODUCT_CONFIRMATION_REQUIRED', error: 'Проверьте', cards: [], draft },
            { status: 409 }
          );
  });
  async function open(term = 'Варенье') {
    show(<FamilyListScreen listId="supper" />);
    await screen.findByText('Товар one');
    type(term);
  }

  it('is made from its list, after the form has named the catalogue of the family', async () => {
    await open();
    await press('Создать через AI');
    expect(await screen.findByText(NOTE)).toBeVisible();
    expect(callsTo(CREATE)).toHaveLength(1);
    await press('Создать товар');
    expect(await screen.findByRole('button', { name: 'Сгенерировать' })).toBeVisible();
    const [, confirmed] = callsTo(CREATE);
    expect(confirmed).toMatchObject({
      membership: 'A:1',
      body: {
        productName: 'Варенье',
        draft,
        confirmation: { name: 'Варенье', rejected: [], draft },
      },
    });
    expect(callsTo(ITEMS)).toMatchObject([
      { membership: 'A:1', body: { items: [{ productId: 'jam', variantId: null }] } },
    ]);
    expect(calls.some(({ path }) => path.includes('/smart-create'))).toBe(false);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('gets its picture through the route of the family', async () => {
    const PICTURE = '/api/family/products/picture';
    answers[`POST ${PICTURE}`] = () => ({ imageUrl: 'https://utfs.io/f/jam.webp' });
    answers[`PUT ${PICTURE}`] = () => ({ imageUrl: 'https://utfs.io/f/jam.webp' });
    await open();
    await press('Создать через AI');
    await press('Создать товар');
    await press('Сгенерировать');
    const before = callsTo('GET /api/family/lists/supper').length;
    await press('Сохранить картинку');
    await waitFor(() =>
      expect(callsTo('GET /api/family/lists/supper').length).toBeGreaterThan(before)
    );
    for (const method of ['POST', 'PUT']) {
      expect(callsTo(`${method} ${PICTURE}`)).toMatchObject([
        { membership: 'A:1', body: { scope: 'scope-1', productId: 'jam' } },
      ]);
    }
  });

  it('is only added again when the list did not take it', async () => {
    answers[ITEMS] = () => refusal('FAMILY_FAILED', 500);
    await open();
    await press('Создать через AI');
    await press('Создать товар');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Товар создан в каталоге семьи, но не удалось добавить его в список.'
    );
    answers[ITEMS] = () => ({ added: 1 });
    await press('Повторить добавление в список');
    expect(await screen.findByRole('button', { name: 'Сгенерировать' })).toBeVisible();
    expect(callsTo(CREATE)).toHaveLength(2);
    expect(callsTo(ITEMS)).toHaveLength(2);
  });

  describe('when the page turns to another target', () => {
    // The catalogue stays the same page when only its address changes.
    const page = () => (
      <QueryClientProvider client={client}>
        <FamilySwitchProvider enabled>
          <CategoriesPage />
        </FamilySwitchProvider>
      </QueryClientProvider>
    );
    const changes = {
      'another list': () => {
        nav.search = new URLSearchParams('familyListId=dinner');
      },
      'another membership': () => {
        answers['GET /api/family'] = () => ({ family: family('A', { membership: 'A:2' }) });
        void client.invalidateQueries();
      },
    };
    const posts = () => calls.filter(({ method }) => method === 'POST');
    async function openCatalogue() {
      nav.search = new URLSearchParams('familyListId=supper');
      answers['GET /api/family/lists/dinner'] = () => ({ list: list({ id: 'dinner' }) });
      const { rerender } = show(<CategoriesPage />);
      await allAnswered();
      type('Варенье');
      return async (change: keyof typeof changes) => {
        await act(async () => changes[change]());
        rerender(page());
        // The page stands on the new target; what the former one waits for has not come yet.
        await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
      };
    }
    const nothingLeft = () => {
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(screen.queryByText(NOTE)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Создать товар' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Сгенерировать' })).toBeNull();
      expect(nav.router.push).not.toHaveBeenCalled();
    };

    it.each(['another list', 'another membership'] as const)(
      'leaves the open proposal behind: %s',
      async (change) => {
        const turn = await openCatalogue();
        await press('Создать через AI');
        expect(await screen.findByText(NOTE)).toBeVisible();
        await turn(change);
        await allAnswered();
        nothingLeft();
        expect(posts()).toHaveLength(1);
      }
    );

    it.each(['another list', 'another membership'] as const)(
      'takes no late answer of a creation, and adds nothing: %s',
      async (change) => {
        const turn = await openCatalogue();
        await press('Создать через AI');
        const late = Promise.withResolvers<unknown>();
        answers[CREATE] = () => late.promise;
        await press('Создать товар');
        await waitFor(() => expect(callsTo(CREATE)).toHaveLength(2));
        await turn(change);
        late.resolve({ product: { id: 'jam', name: 'Варенье', nameEn: 'Jam' }, emojiOffer: offer });
        await allAnswered();
        nothingLeft();
        // Two presses of the former target and not one addition, to this list or to the former one.
        expect(posts().map(({ path }) => path)).toEqual(Array(2).fill(CREATE.slice(5)));
      }
    );

    it('is not taken back to the former list by a late addition', async () => {
      answers[SEARCH('Варенье')] = () => ({ products: [jam] });
      const turn = await openCatalogue();
      const late = Promise.withResolvers<unknown>();
      answers[ITEMS] = () => late.promise;
      fireEvent.click((await screen.findAllByRole('button', { name: /^Варенье/ }))[0]);
      await waitFor(() => expect(callsTo(ITEMS)).toHaveLength(1));
      await turn('another list');
      late.resolve({ added: 1 });
      await allAnswered();
      nothingLeft();
      expect(posts()).toHaveLength(1);
    });

    it('keeps what was typed before the membership was known', async () => {
      nav.search = new URLSearchParams('familyListId=supper');
      const known = Promise.withResolvers<unknown>();
      answers['GET /api/family'] = () => known.promise;
      show(<CategoriesPage />);
      await screen.findByRole('textbox');
      type('Варенье');
      known.resolve({ family: family('A') });
      await allAnswered();
      expect(screen.getByRole('textbox')).toHaveValue('Варенье');
    });
  });

  it('is not made instead of an existing card, and the person takes that one', async () => {
    answers[CREATE] = () => ({ exists: true, product: { ...jam, match: 'exact' } });
    await open();
    await press('Создать через AI');
    expect(await screen.findByText(/Такой товар уже есть/)).toBeVisible();
    expect(screen.queryByText(NOTE)).toBeNull();
    await press(/Варенье/);
    await waitFor(() => expect(callsTo(ITEMS)).toHaveLength(1));
  });

  it('may be another one than the similar cards, but not than one of the same name', async () => {
    answers[SEARCH('Варенье')] = () => ({ products: [jam] });
    await open();
    await press('Нет, это другой товар');
    await waitFor(() => expect(callsTo(CREATE)).toHaveLength(1));
    expect(callsTo(CREATE)[0].body.confirmation).toEqual({ name: 'Варенье', rejected: ['jam'] });
    answers[SEARCH('Джем')] = () => ({ products: [{ ...jam, match: 'exact' }] });
    type('Джем');
    await trash();
    await allAnswered();
    expect(screen.queryByRole('button', { name: 'Нет, это другой товар' })).toBeNull();
  });

  it.each([
    ['LIST_COMPLETED', 409, 'Список уже завершён, изменить его нельзя.'],
    ['FAMILY_FAILED', 500, 'Не удалось выполнить действие. Попробуйте ещё раз.'],
  ])('says why it was not made: %s', async (code, status, text) => {
    answers[CREATE] = () => refusal(code, status);
    await open();
    await press('Создать через AI');
    expect(await screen.findByText(text)).toBeVisible();
    expect(callsTo(ITEMS)).toEqual([]);
  });

  it('hides the family when the refusal is about the membership', async () => {
    answers[CREATE] = () => refusal('FAMILY_NOT_FOUND', 404);
    await open();
    answers['GET /api/family'] = () => ({ family: null });
    await press('Создать через AI');
    await waitFor(() => expect(screen.queryByText('Товар one')).toBeNull());
  });

  describe('its deletion', () => {
    const apple = productCard('apple', 'Яблоко', 'Apple', 'words');
    beforeEach(() => {
      answers[SEARCH('Варенье')] = () => ({ products: [jam, apple] });
    });

    it('has a button in its row only, which adds nothing', async () => {
      await open();
      fireEvent.click(await trash());
      expect(
        screen.getAllByRole('button', { name: /^Удалить товар семьи/, hidden: true })
      ).toHaveLength(1);
      const dialog = screen.getByRole('dialog', { name: 'Удалить товар?' });
      expect(dialog).toHaveTextContent('Варенье');
      expect(dialog).toHaveTextContent(
        'Товар исчезнет у всей семьи. В списках останется его название без картинки.'
      );
      expect((await trashHidden()).closest('button button')).toBeNull();
      await allAnswered();
      expect(callsTo(DELETE)).toEqual([]);
      expect(callsTo(ITEMS)).toEqual([]);
    });
    const trashHidden = () =>
      screen.findByRole('button', { name: 'Удалить товар семьи: Варенье', hidden: true });

    it.each(['the button', 'Escape'])('gives the focus back after a refusal by %s', async (how) => {
      await open();
      fireEvent.click(await trash());
      const dialog = screen.getByRole('dialog');
      // A press inside of the question is not a press outside of the search.
      fireEvent.mouseDown(dialog);
      if (how === 'Escape') fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      else await press('Отмена');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(await trash()).toHaveFocus();
      expect(callsTo(DELETE)).toEqual([]);
    });

    it('takes the product out of the search and reads the list and the journal again', async () => {
      answers[DELETE] = () => {
        answers[SEARCH('Варенье')] = () => ({ products: [apple] });
      };
      await open();
      await screen.findByRole('button', { name: /Яблоко/ });
      const journal = familyKeys.journal('A:1');
      client.setQueryData(journal, { pages: [], pageParams: [] });
      const before = callsTo('GET /api/family/lists/supper').length;
      fireEvent.click(await trash());
      await press('Удалить');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByRole('button', { name: /Варенье/ })).toBeNull();
      expect(screen.getByRole('button', { name: /Яблоко/ })).toBeVisible();
      expect(screen.getByRole('textbox')).toHaveFocus();
      expect(callsTo(DELETE)).toMatchObject([{ membership: 'A:1' }]);
      await waitFor(() =>
        expect(callsTo('GET /api/family/lists/supper').length).toBeGreaterThan(before)
      );
      expect(client.getQueryState(journal)?.isInvalidated).toBe(true);
    });

    it('is refused in the question when another member was first', async () => {
      answers[DELETE] = () => {
        answers[SEARCH('Варенье')] = () => ({ products: [apple] });
        return refusal('PRODUCT_NOT_FOUND', 404);
      };
      await open();
      fireEvent.click(await trash());
      await press('Удалить');
      expect(await screen.findByRole('alert')).toHaveTextContent('Товар не найден.');
      await press('Отмена');
      await allAnswered();
      expect(screen.queryByRole('button', { name: /Варенье/ })).toBeNull();
      expect(screen.getByRole('textbox')).toHaveFocus();
    });
  });
});

describe('the catalogue opened for a family list', () => {
  beforeEach(() => useLists.setState({ activeListId: 'chosen' }));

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
    answers['GET /api/family/lists/supper'] = () => ({ list: list() });
    answers['POST /api/family/lists/supper/items'] = () => ({ added: 1 });
    show(<ProductsPage />);
    await allAnswered();
    fireEvent.click(screen.getByRole('button', { name: /Молоко/ }));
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

  // The address alone says that the target is a family list. When that list cannot be used, the
  // page says why; it never turns to the personal list, which takes everything it is given here.
  describe('and that list cannot be used', () => {
    const OFF = 'Семейные списки сейчас недоступны.';
    const GUEST = 'Семейные списки доступны после регистрации.';
    const GONE = /доступ к семье закрыт/;
    const chosen = () => renderHook(() => useLists((state) => state.activeListId)).result.current;
    const writes = () => calls.filter(({ method }) => method !== 'GET');

    beforeEach(() => {
      answers['GET /api/products?categoryId=dairy'] = () => [milk];
      answers['GET /api/lists'] = () => [
        { id: 'mine', name: 'Мой', isActive: true, _count: { items: 1 } },
        { id: 'chosen', name: 'Выбранный', isActive: false, _count: { items: 1 } },
      ];
      for (const id of ['mine', 'chosen']) answers[`POST /api/lists/${id}/items`] = () => ({});
      answers['GET /api/family/lists/supper'] = () => ({ list: list() });
      answers['POST /api/family/lists/supper/items'] = () => refusal('FAMILY_NOT_FOUND', 404);
    });

    /**
     * Does what a person can do to add milk: marks the card and presses the button. It waits for the
     * answers, not for the reason on the page, which may stand there before the products. Tells
     * whether there was a card to mark.
     */
    async function tryToAdd() {
      await allAnswered();
      const card = screen.queryByRole('button', { name: /Молоко/ });
      if (card) fireEvent.click(card);
      const add = screen.queryByRole('button', { name: 'Добавить' });
      if (add) fireEvent.click(add);
      await allAnswered();
      return card !== null;
    }

    const cases: [
      string,
      string,
      string | RegExp,
      { enabled?: boolean; before?: () => void; marks?: boolean },
    ][] = [
      ['a fresh load with the switch off', 'familyListId=supper', OFF, { enabled: false }],
      [
        'both parameters, the switch off',
        'listId=mine&familyListId=supper',
        OFF,
        { enabled: false },
      ],
      [
        'a guest',
        'familyListId=supper',
        GUEST,
        { before: () => (auth.data = { user: { id: 'anna', isGuest: true } }) },
      ],
      [
        'a person who signed out',
        'familyListId=supper',
        GUEST,
        {
          before: () => {
            auth.data = null;
            auth.status = 'unauthenticated';
          },
          // The products are there to be marked before the sign-in.
          marks: true,
        },
      ],
      [
        'a person who left the family',
        'familyListId=supper',
        GONE,
        { before: () => (answers['GET /api/family'] = () => ({ family: null })) },
      ],
      [
        'a list of a former family',
        'listId=mine&familyListId=supper',
        GONE,
        {
          before: () => {
            answers['GET /api/family'] = () => ({ family: family('B') });
            answers['GET /api/family/lists/supper'] = () => refusal('FAMILY_NOT_FOUND', 404);
          },
        },
      ],
      [
        'a completed list',
        'familyListId=supper',
        'Список уже завершён, изменить его нельзя.',
        {
          before: () =>
            (answers['GET /api/family/lists/supper'] = () => ({
              list: list({ state: 'completed' }),
            })),
        },
      ],
      ['an empty value', 'familyListId=', GONE, {}],
      ['an empty value next to a personal list', 'listId=mine&familyListId=', GONE, {}],
      ['a repeated value', 'familyListId=supper&familyListId=other', GONE, {}],
      ['a value that is not an id', 'familyListId=..%2F..%2Flists', GONE, {}],
    ];

    it.each(cases)('adds nothing from a category: %s', async (_name, address, text, more) => {
      nav.search = new URLSearchParams(address);
      more.before?.();
      show(<ProductsPage />, more.enabled ?? true);
      expect(await tryToAdd()).toBe(more.marks ?? false);
      expect(callsTo('GET /api/products?categoryId=dairy')).toHaveLength(1);
      expect(writes()).toEqual([]);
      expect(screen.getByText(text)).toBeVisible();
      expect(await tryToAdd()).toBe(more.marks ?? false);
      expect(writes()).toEqual([]);
      expect(chosen()).toBe('chosen');
      expect(screen.queryByRole('button', { name: /Добавить свой/ })).toBeNull();
      const back = screen.getByRole('link', { name: /Назад к категориям/ });
      const kept = new URL(back.getAttribute('href')!, 'http://localhost').searchParams;
      expect(kept.getAll('familyListId')).toEqual(nav.search.getAll('familyListId'));
      // The ordinary catalogue is one press away, and only a press leads there.
      expect(screen.getByRole('link', { name: 'Каталог' })).toHaveAttribute('href', '/categories');
    });

    it.each(cases)('searches for no personal list: %s', async (_name, address, text, more) => {
      nav.search = new URLSearchParams(address);
      more.before?.();
      show(<CategoriesPage />, more.enabled ?? true);
      const [link] = await screen.findAllByTestId('category-link');
      expect(link.getAttribute('href')).toMatch(/^\/categories\/dairy\/products\?familyListId=/);
      expect(screen.getAllByTestId('category-link')).toHaveLength(1);
      const kept = new URL(link.getAttribute('href')!, 'http://localhost').searchParams;
      expect(kept.getAll('familyListId')).toEqual(nav.search.getAll('familyListId'));
      expect(await screen.findByText(text)).toBeVisible();
      await allAnswered();
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.getByRole('link', { name: 'Каталог' })).toHaveAttribute('href', '/categories');
      expect(writes()).toEqual([]);
      expect(chosen()).toBe('chosen');
    });

    it('stays closed after a refusal and a reload', async () => {
      nav.search = new URLSearchParams('familyListId=supper');
      answers['POST /api/family/lists/supper/items'] = () => refusal('FAMILY_OFF', 503);
      const { unmount } = show(<ProductsPage />);
      expect(await tryToAdd()).toBe(true);
      expect(await screen.findByText(OFF)).toBeVisible();
      expect(writes()).toHaveLength(1);
      unmount();
      show(<ProductsPage />, false);
      expect(await tryToAdd()).toBe(false);
      expect(writes().map(({ path }) => path)).toEqual(['/api/family/lists/supper/items']);
      expect(await screen.findByText(OFF)).toBeVisible();
    });

    it('lets nobody mark anything for a list that a sign-in would not open', async () => {
      nav.search = new URLSearchParams('familyListId=supper');
      auth.data = null;
      auth.status = 'unauthenticated';
      show(<ProductsPage />, false);
      expect(await screen.findByText(OFF)).toBeVisible();
      await allAnswered();
      expect(callsTo('GET /api/products?categoryId=dairy')).toHaveLength(1);
      expect(screen.queryByText('Молоко')).toBeNull();
    });

    it('chooses no personal list while the session is still loading', async () => {
      nav.search = new URLSearchParams('listId=mine&familyListId=supper');
      auth.data = null;
      auth.status = 'loading';
      show(<ProductsPage />);
      expect(await tryToAdd()).toBe(true);
      expect(writes()).toEqual([]);
      expect(chosen()).toBe('chosen');
      expect(screen.getByRole('link', { name: 'Войти и добавить' })).toBeVisible();
    });

    it('keeps the target over a sign-in, with what was marked', async () => {
      nav.search = new URLSearchParams('familyListId=supper');
      auth.data = null;
      auth.status = 'unauthenticated';
      const { unmount } = show(<ProductsPage />);
      expect(await tryToAdd()).toBe(true);
      const link = screen.getByRole('link', { name: 'Войти и добавить' });
      expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
        '/login?callbackUrl=/?familyListId=supper'
      );
      fireEvent.click(link);
      unmount();
      auth.data = { user: { id: 'anna' } };
      auth.status = 'authenticated';
      answers['POST /api/family/lists/supper/items'] = () => ({ added: 1 });
      show(<ProductsPage />);
      await press(/^Добавить/);
      await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/lists/family/supper'));
      expect(writes().map(({ path }) => path)).toEqual(['/api/family/lists/supper/items']);
    });

    it.each([true, false])('starts no personal list of its own, the switch on: %s', async (on) => {
      nav.search = new URLSearchParams('familyListId=supper');
      answers['GET /api/lists'] = () => [];
      answers['POST /api/lists/init'] = () => [];
      show(<ProductsPage />, on);
      await screen.findAllByText(on ? 'Добавляем в семейный список.' : OFF);
      await allAnswered();
      expect(writes()).toEqual([]);
    });

    it.each([true, false])('takes no favourites, the switch on: %s', async (enabled) => {
      nav.search = new URLSearchParams('listId=mine&familyListId=supper');
      answers['GET /api/favorites'] = () => [{ id: 'f1', productId: 'milk', product: milk }];
      show(<FavoritesPage />, enabled);
      expect(await tryToAdd()).toBe(false);
      expect(writes()).toEqual([]);
      expect(chosen()).toBe('chosen');
      expect(screen.getByRole('alert')).toBeVisible();
    });

    it('adds to the family list when the address names a personal one too', async () => {
      nav.search = new URLSearchParams('listId=mine&familyListId=supper');
      answers['POST /api/family/lists/supper/items'] = () => ({ added: 1 });
      show(<ProductsPage />);
      expect(await tryToAdd()).toBe(true);
      await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/lists/family/supper'));
      expect(writes().map(({ path }) => path)).toEqual(['/api/family/lists/supper/items']);
      expect(chosen()).toBe('chosen');
    });

    it.each([true, false])('leaves a personal address as it was, the switch on: %s', async (on) => {
      nav.search = new URLSearchParams('listId=mine');
      show(<ProductsPage />, on);
      expect(await tryToAdd()).toBe(true);
      await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/lists/mine'));
      expect(writes().map(({ path }) => path)).toEqual(['/api/lists/mine/items']);
      expect(chosen()).toBe('mine');
    });
  });
});

// N2 of the review: the server has said that the membership is over, and nothing else answers.
describe('a membership the server has refused', () => {
  const cached = () =>
    client.getQueriesData({ queryKey: familyKeys.data }).filter(([, data]) => data !== undefined);
  const silent = () => new Promise(() => {});

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['GET /api/family/lists'] = () => ({ lists: [summary] });
  });

  it.each([
    ['does not answer', silent],
    ['fails', () => Response.json({}, { status: 500 })],
  ])('is hidden and forgotten at once while /api/family %s', async (_name, answer) => {
    show(<FamilyListsScreen />);
    expect(await screen.findByText('На ужин')).toBeVisible();
    answers['GET /api/family/lists'] = () => refusal('FAMILY_NOT_FOUND', 404);
    answers['GET /api/family'] = answer;
    await act(() => vi.advanceTimersByTimeAsync(5_500));
    expect(screen.queryByText('На ужин')).toBeNull();
    expect(screen.queryByText('Семья A')).toBeNull();
    expect(screen.getByText(/доступ к семье закрыт/)).toBeVisible();
    expect(cached()).toEqual([]);
    expect(client.getQueryData(familyKeys.mine)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5_500));
    expect(screen.queryByText('Семья A')).toBeNull();
  });

  it.each([
    ['no answer comes', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the server fails', () => refusal('FAMILY_FAILED', 500)],
  ])('stays on the screen when only %s', async (_name, down) => {
    show(<FamilyListsScreen />);
    expect(await screen.findByText('На ужин')).toBeVisible();
    answers['GET /api/family/lists'] = answers['GET /api/family'] = down;
    await act(async () => void client.invalidateQueries({ queryKey: familyKeys.mine }));
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(screen.getByText('На ужин')).toBeVisible();
    expect(screen.getByText('Семья A')).toBeVisible();
    expect(cached()).toHaveLength(1);
  });

  it('gives way to the next one after joining again', async () => {
    show(<FamilyListsScreen />);
    expect(await screen.findByText('На ужин')).toBeVisible();
    answers['GET /api/family/lists'] = ({ membership }) =>
      membership === 'A:2'
        ? { lists: [{ ...summary, name: 'Новый' }] }
        : refusal('FAMILY_NOT_FOUND', 404);
    answers['GET /api/family'] = () => ({ family: family('A', { membership: 'A:2' }) });
    await act(() => vi.advanceTimersByTimeAsync(5_500));
    expect(await screen.findByText('Новый')).toBeVisible();
    expect(screen.queryByText('На ужин')).toBeNull();
  });

  it('does not take the present one with it when its answer is late', async () => {
    let refuse = () => {};
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    answers['POST /api/family/lists'] = () =>
      new Promise((resolve) => (refuse = () => resolve(refusal('FAMILY_NOT_FOUND', 404))));
    show(<FamilyListsScreen />);
    await press(/Новый список/);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Х' } });
    await press('Создать');
    await waitFor(() => expect(callsTo('POST /api/family/lists')).toHaveLength(1));
    answers['GET /api/family'] = () => ({ family: family('A', { membership: 'A:2' }) });
    await act(() => client.invalidateQueries({ queryKey: familyKeys.mine }));
    // Nothing answers any more, so what is on the screen is what was kept.
    answers['GET /api/family'] = silent;
    await act(async () => refuse());
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(client.getQueryData(familyKeys.mine)).toMatchObject({ membership: 'A:2' });
    expect(screen.getByText('На ужин')).toBeVisible();
  });

  // One list may be gone while the family is not, so the refusal alone does not say which it is.
  it('is hidden when a list is refused and /api/family cannot say why', async () => {
    answers['GET /api/family/lists/supper'] = () => ({ list: list() });
    show(<FamilyListScreen listId="supper" />);
    expect(await screen.findByText('Товар one')).toBeVisible();
    client.setQueryData(familyKeys.lists('A:1'), [summary]);
    answers['GET /api/family/lists/supper'] = () => refusal('FAMILY_NOT_FOUND', 404);
    answers['GET /api/family'] = () => Response.json({}, { status: 500 });
    await act(() => vi.advanceTimersByTimeAsync(5_500));
    expect(screen.queryByText('Товар one')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(cached()).toEqual([]);
    expect(client.getQueryData(familyKeys.mine)).toBeUndefined();
  });

  it('stays when a list alone is gone, and the page asks no more', async () => {
    answers['GET /api/family/lists/supper'] = () => refusal('FAMILY_NOT_FOUND', 404);
    show(<FamilyListScreen listId="supper" />);
    expect(await screen.findByText(/доступ к семье закрыт/)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(client.getQueryData(familyKeys.mine)).toMatchObject({ membership: 'A:1' });
    expect(callsTo('GET /api/family/lists/supper')).toHaveLength(1);
    expect(callsTo('GET /api/family').length).toBeLessThan(4);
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

// FR-14. The window is the personal one; its own rules are tested in src/components/shopping.
describe('the import into a family list', () => {
  const IMPORT = 'POST /api/family/lists/supper/import';
  const results = (more: object = {}) => ({
    results: {
      added: [{ id: 'apple', name: 'Яблоко', category: 'Фрукты' }],
      created: [],
      unresolved: [],
      ...more,
    },
  });
  const refused = (code: string, status: number, error: string) =>
    Response.json(
      { error, code },
      { status, headers: { [LOCALIZED_API_ERROR_HEADER]: LOCALIZED_API_ERROR_VALUE } }
    );
  const window_ = () => screen.queryByRole('dialog', { name: 'Импорт списка' });
  const review = async (text: string) => {
    fireEvent.click(await screen.findByRole('button', { name: 'Импорт из текста' }));
    fireEvent.change(within(window_()!).getByRole('textbox'), { target: { value: text } });
    await press('Проверить строки');
  };

  beforeEach(() => {
    answers['GET /api/family/lists/supper'] = () => ({ list: list() });
    answers = new Proxy(answers, {
      get: (known, key: string) =>
        known[key] ??
        (key.startsWith('GET /api/family/search?') ? () => ({ products: [] }) : undefined),
    });
  });

  it('names the family and the list before anything is sent, and asks the family only', async () => {
    show(<FamilyListScreen listId="supper" />);
    // The second line is of several names, so the window asks for the cards of the whole line.
    await review('Яблоко\nСоль, морская');
    await waitFor(() =>
      expect(calls.some(({ path }) => path.startsWith('/api/family/search?'))).toBe(true)
    );
    await allAnswered();
    expect(
      within(window_()!).getByText('Товары добавятся в список «На ужин» семьи «Семья A».')
    ).toBeVisible();
    expect(callsTo(IMPORT)).toEqual([]);

    answers[IMPORT] = () => results();
    answers['GET /api/family/lists/supper'] = () => ({ list: list({ items: [item('new')] }) });
    await press('Импортировать');
    expect(await screen.findByText('Импорт завершён!')).toBeVisible();
    expect(callsTo(IMPORT)).toMatchObject([
      { membership: 'A:1', body: { text: expect.stringMatching(/^Яблоко\nСоль/) } },
    ]);
    // The list behind the window is read again.
    expect(await screen.findByText('Товар new')).toBeInTheDocument();
    expect(
      calls.map(({ path }) => path).filter((path) => /^\/api\/(search|lists)/.test(path))
    ).toEqual([]);
    for (const { membership } of calls.filter(({ path }) => path.includes('/search?'))) {
      expect(membership).toBe('A:1');
    }
  });

  it('opens from an empty list, and its report stays when the first rows arrive', async () => {
    answers['GET /api/family/lists/supper'] = () => ({ list: list({ items: [], itemCount: 0 }) });
    show(<FamilyListScreen listId="supper" />);
    await review('Яблоко\nТархун');
    const draft = { nameRu: 'Тархун', nameEn: 'Tarragon', categoryId: 'home' };
    answers[IMPORT] = () =>
      results({
        unresolved: [
          { line: 1, text: 'Тархун', name: 'Тархун', kind: 'new', cards: [], rejected: [], draft },
        ],
      });
    answers['GET /api/family/lists/supper'] = () => ({ list: list() });
    await press('Импортировать');
    expect(await screen.findByText('Товар one')).toBeInTheDocument();
    const report = within(window_()!);
    expect(report.getByText('Тархун')).toBeVisible();
    // Before a product is created, the window says whose it will be.
    expect(report.getByText(/в каталоге вашей семьи/)).toBeVisible();
    expect(report.getByText(/списо?к «На ужин» семьи «Семья A»/)).toBeVisible();
  });

  it('is not there for a completed list', async () => {
    answers['GET /api/family/lists/supper'] = () => ({ list: list({ state: 'completed' }) });
    show(<FamilyListScreen listId="supper" />);
    expect(await screen.findByText('Товар one')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Импорт из текста' })).toBeNull();
  });

  it.each([
    ['another membership', 'A:2', 'supper'],
    ['another list', 'A:1', 'breakfast'],
  ])('leaves the window with %s, and a late answer goes nowhere', async (_name, next, listId) => {
    let answer = (_value: unknown) => {};
    answers['GET /api/family/lists/breakfast'] = () => ({
      list: list({ id: 'breakfast', name: 'Завтрак' }),
    });
    answers[IMPORT] = () => new Promise((resolve) => (answer = resolve));
    const { rerender } = show(<FamilyListScreen listId="supper" />);
    await review('Тайна прежней семьи');
    await press('Импортировать');
    await waitFor(() => expect(callsTo(IMPORT)).toHaveLength(1));

    answers['GET /api/family'] = () => ({ family: family('A', { membership: next }) });
    rerender(
      <QueryClientProvider client={client}>
        <FamilySwitchProvider enabled>
          <FamilyListScreen listId={listId} />
        </FamilySwitchProvider>
      </QueryClientProvider>
    );
    await act(() => client.invalidateQueries({ queryKey: familyKeys.mine }));
    await waitFor(() => expect(window_()).toBeNull());
    await act(async () => answer(results()));
    await allAnswered();
    expect(window_()).toBeNull();
    // The next window begins empty, and the timer of the former one does not close it.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Импорт из текста' }));
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(within(window_()!).getByRole('textbox')).toHaveValue('');
  });

  it('says why a completed list takes nothing, and shows that behind the window', async () => {
    show(<FamilyListScreen listId="supper" />);
    await review('Яблоко');
    answers[IMPORT] = () => refused('LIST_COMPLETED', 409, 'Список уже завершён.');
    answers['GET /api/family/lists/supper'] = () => ({ list: list({ state: 'completed' }) });
    await press('Импортировать');
    expect(await screen.findByText('Список уже завершён.')).toBeVisible();
    expect(await screen.findByText('Список завершён.')).toBeInTheDocument();
  });

  it('is gone with everything typed when the family refuses', async () => {
    show(<FamilyListScreen listId="supper" />);
    await review('Яблоко');
    answers[IMPORT] = () => refused('FAMILY_NOT_FOUND', 404, 'нет');
    answers['GET /api/family/lists/supper'] = () => refusal('FAMILY_NOT_FOUND', 404);
    answers['GET /api/family'] = () => ({ family: null });
    await press('Импортировать');
    expect(await screen.findByText(/доступ к семье закрыт/)).toBeVisible();
    expect(window_()).toBeNull();
  });
});
