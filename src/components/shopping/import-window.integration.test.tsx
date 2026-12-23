import { fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { renderWithIntl } from '@/test/intl';

// AC-17: the import window, the real POST /api/lists/import-text and a real PostgreSQL. Only the AI
// provider, the session and the network between the window and the route are faked: the network
// carries a step out and loses its answer. Opt-in: set INTEGRATION_DATABASE_URL to a disposable,
// migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;

const provider = vi.hoisted(() => ({ prompts: [] as string[], reply: '', userId: '' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        provider.prompts.push(contents);
        return { text: provider.reply };
      },
    };
  },
}));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: provider.userId, role: 'USER' } } }),
}));
// The cleanup acts on the whole database and would take the rows its own test is counting.
vi.mock('@/lib/services/import-request-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/import-request-store')>()),
  deleteExpiredImportSteps: async () => undefined,
}));
vi.mock('@/lib/prisma', async () => {
  const { createHookedPrisma } = await import('@/test/hooked-prisma');
  return createHookedPrisma(process.env.INTEGRATION_DATABASE_URL);
});

describe.skipIf(!url)('AC-17: a mixed import whose answers are lost', () => {
  // Every name has letters of its own: names that share them would look similar to the search.
  const letters = () =>
    Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.random() * 26)).join('');
  const [tag, cheeseTag, teaTag] = [letters(), letters(), letters()];
  const milk = `Молоко${tag}`;
  const cheese = `Сыр${cheeseTag} твёрдый`;
  const tea = `Чай${teaTag} чёрный`;
  const soda = `Тархун${tag}`;
  const compote = `Компотик${tag}`;
  const text = `${milk} 2 л\nсыр${cheeseTag} 1 кг\n${soda} 3 шт\nчай${teaTag}\n${compote}`;

  let db: PrismaClient;
  let Modal: typeof import('./ImportListModal').default;
  let categoryId: string;
  let listId: string;
  let loseAnswers: number;
  let exchange: Array<{ request: { requestId: string; text: string }; answer: unknown }>;

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
    // The monthly budget is one for the whole database: earlier runs must not exhaust it.
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    ({ prisma: db } = await import('@/lib/prisma'));
    ({ default: Modal } = await import('./ImportListModal'));
    const { POST } = await import('@/app/api/lists/import-text/route');
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/search')) return Response.json([]);
      const response = await POST(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
          body: String(init?.body),
        })
      );
      exchange.push({
        request: JSON.parse(String(init?.body)),
        answer: await response.clone().json(),
      });
      if (loseAnswers > 0) {
        loseAnswers -= 1;
        throw new TypeError('Failed to fetch');
      }
      return response;
    });
    const order = 2_000_000 + Math.floor(Math.random() * 1_000_000);
    const category = { name: `Разное ${tag}`, nameEn: `Misc ${tag}`, emoji: '🧺', order };
    categoryId = (await db.category.create({ data: category })).id;
    for (const [name, nameEn] of [
      [milk, `Milk${tag}`],
      [cheese, `Hard cheese ${cheeseTag}`],
      [tea, `Black tea ${teaTag}`],
    ]) {
      await db.product.create({ data: { name, nameEn, emoji: '🥛', categoryId } });
    }
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (!db) return;
    await db.user.deleteMany({ where: { email: { endsWith: `-${tag}@example.test` } } });
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    provider.prompts = [];
    const entry = (line: number, nameRu: string, nameEn: string) => ({
      line,
      nameRu,
      nameEn,
      categoryName: `Misc ${tag}`,
    });
    provider.reply = JSON.stringify([
      entry(1, soda, `Tarragon${tag}`),
      entry(2, compote, `Compote${tag}`),
    ]);
    const email = `window-${Math.random().toString(36).slice(2)}-${tag}@example.test`;
    provider.userId = (await db.user.create({ data: { email } })).id;
    listId = (await db.list.create({ data: { userId: provider.userId, name: 'Покупки' } })).id;
    exchange = [];
  });

  const items = async () =>
    (await db.item.findMany({ where: { listId }, include: { product: true } }))
      .map(({ product, note }) => [product.name, note])
      .sort();
  const buttons = (name: string | RegExp) => screen.getAllByRole('button', { name });
  const lostNotice = () => screen.findByText('Неизвестно, завершился ли разбор.');

  it.each([
    {
      action: 'one card',
      press: () => buttons(new RegExp(`^${cheese}`))[0],
      sent: [`сыр${cheeseTag} 1 кг`],
      added: [[cheese, `сыр${cheeseTag} 1 кг`]],
      left: 3,
    },
    {
      action: '"accept all"',
      press: () => buttons('Добавить предложенные: 2')[0],
      sent: [`сыр${cheeseTag} 1 кг`, `чай${teaTag}`],
      added: [
        [cheese, `сыр${cheeseTag} 1 кг`],
        [tea, `чай${teaTag}`],
      ],
      left: 2,
    },
    {
      action: 'create one',
      press: () => buttons('Создать')[0],
      sent: [`${soda} 3 шт`],
      added: [[soda, '3 шт']],
      left: 3,
    },
    {
      action: '"create N new"',
      press: () => buttons('Создать 2 новых')[0],
      sent: [`${soda} 3 шт`, compote],
      added: [
        [soda, '3 шт'],
        [compote, null],
      ],
      left: 2,
    },
  ])('$action', async ({ press, sent, added, left }) => {
    renderWithIntl(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
      >
        <Modal listId={listId} isOpen onClose={vi.fn()} />
      </QueryClientProvider>
    );
    loseAnswers = 1;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
    fireEvent.click(buttons('Проверить строки')[0]);
    expect(exchange).toEqual([]);
    fireEvent.click(buttons(/Импортировать/)[0]);
    await lostNotice();
    expect(await items()).toEqual([[milk, '2 л']]);
    fireEvent.click(buttons(/Разобрать ещё раз/)[0]);
    await screen.findByText('Ждут решения: 4');
    expect(exchange[1]).toEqual(exchange[0]);

    loseAnswers = 1;
    fireEvent.click(press());
    await lostNotice();
    fireEvent.click(press());
    await screen.findByText(`Ждут решения: ${left}`);
    await waitFor(() => expect(exchange).toHaveLength(4));
    expect(exchange[3]).toEqual(exchange[2]);

    const [first, , second] = exchange.map(({ request }) => request);
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.text.split('\n')).toEqual(sent);
    expect(await items()).toEqual([[milk, '2 л'], ...added].sort());
    expect(provider.prompts).toHaveLength(1);
    const created = added.filter(([name]) => name === soda || name === compote);
    expect(await db.product.count({ where: { createdById: provider.userId } })).toBe(
      created.length
    );
  });
});
