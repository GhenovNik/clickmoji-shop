import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { newImportRequestId } from '@/lib/import-request';
import { createFakeCatalog } from '@/test/fake-catalog-db';
import { renderWithIntl } from '@/test/intl';

// The import window against the real POST /api/lists/import-text: the route handler, the decision
// rules, the AI service with its retries and the parsing of its reply run for real. Only the
// provider SDK, the database, the search and the daily quota are faked. Redis is not configured, as
// in production today.

const state = vi.hoisted(() => ({
  catalog: null as unknown as ReturnType<typeof import('@/test/fake-catalog-db').createFakeCatalog>,
  reply: '',
  pending: null as Promise<void> | null,
  overloaded: false,
  rejected: false,
  locale: 'ru',
  transientRemaining: 0,
  attempts: 0,
  refund: vi.fn(async () => 1),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async () => {
        state.attempts += 1;
        if (state.pending) await state.pending;
        if (state.rejected) throw Object.assign(new Error('synthetic rejection'), { status: 400 });
        if (state.transientRemaining > 0) {
          state.transientRemaining -= 1;
          throw Object.assign(new Error('synthetic transient'), { status: 429 });
        }
        if (state.overloaded) throw Object.assign(new Error('synthetic overload'), { status: 503 });
        return { text: state.reply };
      },
    };
  },
}));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: 'user-b', role: 'USER' } } }),
}));
vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }) };
});
// The daily AI budget is covered by src/app/api/ai-daily-quota.test.ts.
vi.mock('@/lib/ai-quota', () => ({ enforceAiQuota: vi.fn(async () => null) }));
vi.mock('@/lib/services/product-search', () => ({
  searchManyProducts: (input: { terms: string[]; userId: string | null }) =>
    state.catalog.search.searchManyProducts(input),
  visibleProductCards: (input: { ids: string[]; userId: string }) =>
    state.catalog.search.visibleProductCards(input),
}));
// The cleanup is covered by the import tests; here only the quota is refunded with a raw query.
vi.mock('@/lib/services/import-request-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/import-request-store')>()),
  deleteExpiredImportSteps: async () => undefined,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_, key) =>
        key === '$executeRaw' ? state.refund : Reflect.get(state.catalog.prisma, key),
    }
  ),
}));

const route = await import('@/app/api/lists/import-text/route');
const { enforceAiQuota } = await import('@/lib/ai-quota');
const { default: ImportListModal } = await import('@/components/shopping/ImportListModal');

const milk = { nameRu: 'Молоко', nameEn: 'Milk', categoryName: 'Dairy', emoji: '🥛' };
const kvass = { line: 1, nameRu: 'Квас', nameEn: 'Kvass', categoryName: 'Dairy', emoji: '🍺' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
  Object.assign(state, {
    catalog: createFakeCatalog(),
    pending: null,
    reply: '[]',
    overloaded: false,
    rejected: false,
    locale: 'ru',
    transientRemaining: 0,
    attempts: 0,
  });
  state.catalog.state.products = [
    {
      id: 'milk',
      name: 'Молоко',
      nameEn: 'Milk',
      categoryId: 'cat-dairy',
      isGlobal: true,
      createdById: null,
    },
  ];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    // The browser sends the language cookie with every request, so the route answers in the
    // language the modal is rendered in.
    vi.fn(async (url: string, init?: RequestInit) =>
      url.startsWith('/api/search')
        ? Response.json([])
        : route.POST(
            new Request(`http://localhost${url}`, {
              ...(init as RequestInit),
              headers: {
                ...(init?.headers as Record<string, string>),
                cookie: `NEXT_LOCALE=${state.locale}`,
              },
            })
          )
    )
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const items = () => state.catalog.state.items.map((item) => item.productId);
const post = (text: string) =>
  route.POST(
    new Request('http://localhost/api/lists/import-text', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, listId: 'list-b', requestId: newImportRequestId() }),
    })
  );

function openWindow(locale: 'ru' | 'en' = 'ru') {
  state.locale = locale;
  renderWithIntl(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
    >
      <ImportListModal listId="list-b" isOpen onClose={vi.fn()} />
    </QueryClientProvider>,
    { locale }
  );
}
function importText(text: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: /Проверить строки|Check the lines/ }));
  fireEvent.click(screen.getByRole('button', { name: /Импортировать|Import$/ }));
}

describe('import report from the real route', () => {
  it('a reply that cannot be parsed compensates the reservation and has no known result', async () => {
    state.reply = 'synthetic invalid JSON';
    const response = await post('квас');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'IMPORT_AI_FAILED' });
    expect(enforceAiQuota).toHaveBeenCalledTimes(1);
    expect(state.refund).toHaveBeenCalledTimes(1);
    expect(state.attempts).toBe(1);
    expect(items()).toEqual([]);
  });

  it('retries after refusals that are not billed remain inside a single text quota reservation', async () => {
    vi.useFakeTimers();
    state.transientRemaining = 2;
    state.reply = JSON.stringify([kvass]);
    const pendingResponse = post('квас');
    await vi.runAllTimersAsync();
    const response = await pendingResponse;
    expect(response.status).toBe(200);
    expect((await response.json()).results.unresolved).toMatchObject([{ kind: 'new' }]);
    expect(state.attempts).toBe(3);
    expect(enforceAiQuota).toHaveBeenCalledTimes(1);
    expect(state.refund).not.toHaveBeenCalled();
  });

  it.each([
    ['ru', 'Не удалось распознать список. Попробуйте ещё раз позже.'],
    ['en', 'Could not recognize the list. Please try again later.'],
    ['es', 'No se pudo reconocer la lista. Inténtalo de nuevo más tarde.'],
  ] as const)('shows a Gemini 400 inline in %s and keeps the text', async (locale, message) => {
    state.rejected = true;
    openWindow(locale === 'es' ? 'en' : locale);
    state.locale = locale;
    importText('квас');
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    fireEvent.click(screen.getByRole('button', { name: /Назад к тексту|Back to the text/ }));
    expect(screen.getByRole('textbox')).toHaveValue('квас');
    expect(state.attempts).toBe(1);
    expect(items()).toEqual([]);
  });

  it('recovers a lost response even when the first retry arrives during recognition', async () => {
    let release!: () => void;
    state.pending = new Promise<void>((resolve) => (release = resolve));
    state.reply = JSON.stringify([kvass]);
    const submit = route.POST;
    let original!: Promise<Response>;
    const drop = vi.spyOn(route, 'POST').mockImplementationOnce(async (request) => {
      original = submit(request);
      throw new TypeError('connection lost');
    });
    try {
      openWindow();
      importText('квас');
      const retry = await screen.findByRole('button', { name: /Разобрать ещё раз/ });
      await waitFor(() => expect(state.attempts).toBe(1));
      fireEvent.click(retry);
      await screen.findByText('Неизвестно, завершился ли разбор');
      release();
      expect((await original).status).toBe(200);
      state.reply = '[]';
      fireEvent.click(screen.getByRole('button', { name: /Импортировать|Разобрать ещё раз/ }));
      expect(await screen.findByRole('button', { name: 'Создать' })).toBeEnabled();
      const ids = vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => url === '/api/lists/import-text')
        .map(([, init]) => JSON.parse(String(init?.body)).requestId);
      expect(ids).toEqual([ids[0], ids[0], ids[0]]);
      expect(state.attempts).toBe(1);
    } finally {
      release();
      drop.mockRestore();
    }
  });

  describe.each([
    ['ru', 'Неизвестно, завершился ли разбор', 'Разобрать ещё раз', 'Создать'],
    ['en', 'It is not known whether the recognition finished', 'Recognize again', 'Create'],
  ] as const)('an overloaded provider (%s)', (locale, message, again, create) => {
    it.each([
      ['a mixed list', 'Молоко 2 л\nквас', ['milk']],
      ['a list without a match', 'квас', []],
    ])('%s: one request, then a new step with the rest on a press', async (_, text, added) => {
      vi.useFakeTimers();
      state.overloaded = true;
      openWindow(locale);
      importText(text);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(state.attempts).toBe(1);
      if (added.length) expect(screen.getByText(message)).toBeVisible();
      else expect(screen.getByRole('alert')).toBeVisible();
      expect(items()).toEqual(added);

      state.overloaded = false;
      state.reply = JSON.stringify([kvass]);
      fireEvent.click(
        screen.getByRole('button', { name: added.length ? again : /Импортировать|Import$/ })
      );
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(screen.getByRole('button', { name: create })).toBeEnabled();
      expect(state.attempts).toBe(2);
      expect(items()).toEqual(added);
      const sent = vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => url === '/api/lists/import-text')
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(sent.map((body) => body.text)).toEqual([text, 'квас']);
      expect(sent[1].requestId).not.toBe(sent[0].requestId);
    });
  });

  it('adds the known product, proposes the new one and creates it only on a press', async () => {
    state.reply = JSON.stringify([
      kvass,
      { line: 2, nameRu: { text: 'Сыр' }, nameEn: ['Cheese'], categoryName: 'Dairy', emoji: 7 },
    ]);
    openWindow();
    importText('Молоко 2 л\nквас\nсыр');
    expect(await screen.findByText('Новый товар: Квас (Молочные продукты)')).toBeVisible();
    expect(items()).toEqual(['milk']);
    // A line the model answered with something unusable stays visible as not recognized.
    expect(screen.getByText('Ждут решения: 2')).toBeVisible();
    expect(screen.getByText('Нераспознанная позиция')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Создать' }));
    await screen.findByText('Ждут решения: 1');
    await waitFor(() => expect(items()).toHaveLength(2));
    const created = state.catalog.state.products.find(({ name }) => name === 'Квас');
    expect(created).toMatchObject({ createdById: 'user-b', isGlobal: false, emoji: '' });
    expect(state.attempts).toBe(1);
    expect(document.body.textContent).not.toMatch(/🍺|🥛/);
  });

  it('a product the model renamed into an existing one is a card to confirm', async () => {
    state.reply = JSON.stringify([{ ...milk, line: 1 }]);
    openWindow();
    importText('млеко');
    const card = await screen.findByRole('button', { name: /^Молоко/ });
    expect(items()).toEqual([]);
    expect(screen.queryByRole('button', { name: /другой товар|Создать/ })).toBeNull();
    fireEvent.click(card);
    await screen.findByText('Импорт завершён!');
    expect(items()).toEqual(['milk']);
    expect(state.catalog.state.products).toHaveLength(1);
  });

  it('rejected cards lead to one parse of all rejected lines, then to drafts', async () => {
    openWindow();
    state.catalog.state.products.push({
      ...state.catalog.state.products[0],
      id: 'oat-milk',
      name: 'Овсяное молоко',
      nameEn: 'Oat milk',
    });
    importText('овсяное\noat');
    const reject = await screen.findAllByRole('button', { name: 'Нет, это другой товар' });
    expect(state.attempts).toBe(0);
    state.reply = JSON.stringify([
      { ...kvass, nameRu: 'Овсянка', nameEn: 'Oatmeal' },
      { ...kvass, line: 2, nameRu: 'Овёс', nameEn: 'Oats' },
    ]);
    for (const button of reject) fireEvent.click(button);
    expect(await screen.findByRole('button', { name: 'Создать 2 новых' })).toBeVisible();
    expect(state.attempts).toBe(1);
  });
});
