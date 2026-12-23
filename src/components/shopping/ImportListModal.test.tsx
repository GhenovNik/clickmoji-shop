import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCALIZED_API_ERROR_HEADER, LOCALIZED_API_ERROR_VALUE } from '@/lib/api-error-source';
import type { ImportIssue, ImportLineChoice } from '@/lib/import-request';
import type { ProductCard } from '@/lib/product-card';
import { renderWithIntl } from '@/test/intl';
import { cardVariant, productCard } from '@/test/product-cards';
import ImportListModal from './ImportListModal';

// What the import window shows and sends (AGE-1979, FR-9 and FR-10). The server is faked here; the
// rules behind its answers are covered by the route tests, and the window against the real route by
// import-route-to-modal.test.tsx.

const milk = productCard('milk', 'Молоко', 'Milk');
const oatMilk = productCard('oat-milk', 'Овсяное молоко', 'Oat milk', 'words');
const draft = { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryId: 'drinks' };

type Sent = { requestId: string; text: string; choices?: ImportLineChoice[] };
type Report = { added?: unknown[]; created?: unknown[]; unresolved?: ImportIssue[] };
let answers: Array<(body: Sent) => Response | Promise<Response>>;
let search: (term: string) => ProductCard[] | Response;
let network: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let onClose: ReturnType<typeof vi.fn<() => void>>;

const report = (results: Report) => () =>
  Response.json({ results: { added: [], created: [], unresolved: [], ...results } });
const lost = () => Promise.reject(new TypeError('Failed to fetch'));
const issue = (text: string, rest: Partial<ImportIssue>): ImportIssue => ({
  line: 0,
  text,
  name: text,
  kind: 'new',
  cards: [],
  rejected: [],
  ...rest,
});
const bodies = (path: string) =>
  network.mock.calls
    .filter(([url]) => url === path)
    .map(([, init]) => JSON.parse(String(init?.body)));
const imports = () => bodies('/api/lists/import-text') as Sent[];
const pictures = () => bodies('/api/admin/products/pending-emoji');

beforeEach(() => {
  answers = [];
  search = () => [];
  network = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/search')) {
      const found = search(new URL(url, 'http://localhost').searchParams.get('q') ?? '');
      return found instanceof Response ? found : Response.json(found);
    }
    if (url === '/api/admin/products/pending-emoji') return Response.json({ imageUrl: '/p.png' });
    if (url !== '/api/lists/import-text') throw new Error(`unexpected fetch ${url}`);
    const answer = answers.shift();
    if (!answer) throw new Error('unexpected import request');
    return answer(JSON.parse(String(init?.body)));
  });
  vi.stubGlobal('fetch', network);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  onClose = vi.fn();
  renderWithIntl(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ImportListModal listId="list-1" isOpen onClose={onClose} />
    </QueryClientProvider>
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const field = () => screen.getByLabelText<HTMLTextAreaElement>('Вставьте список покупок');
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
/** The text is typed and its lines are shown; nothing is sent yet. */
const review = (value: string) => {
  type(value);
  press('Проверить строки');
};
const row = (text: string) => screen.getByText(text, { selector: 'p' }).closest('li')!;
async function importText(text: string, first: (body: Sent) => Response | Promise<Response>) {
  answers.push(first);
  review(text);
  press(/Импортировать/);
  await waitFor(() => expect(imports()).toHaveLength(1));
}

describe('cards for the row being edited', () => {
  const edit = (name: string, value?: string) => {
    press(`Изменить: ${name}`);
    const input = screen.getByLabelText<HTMLInputElement>('Текст строки');
    if (value !== undefined) fireEvent.change(input, { target: { value } });
    return input;
  };
  const moveTo = (input: HTMLInputElement, word: string) => {
    const caret = input.value.indexOf(word) + word.length;
    input.setSelectionRange(caret, caret);
    fireEvent.select(input);
  };

  it('a taken card is sent with its line, and nothing before the confirmation', async () => {
    search = (term) => (term === 'Молоко' ? [milk] : []);
    review('хлеб\nмолоко 2 л\nчай');
    edit('Молоко');
    fireEvent.click(await screen.findByRole('button', { name: /^Молоко/ }));
    expect(screen.getByText('Карточка из каталога')).toBeVisible();
    expect(screen.queryByLabelText('Текст строки')).toBeNull();
    expect(network.mock.calls.every(([url]) => url.startsWith('/api/search'))).toBe(true);

    answers.push(report({}));
    press(/Импортировать/);
    await waitFor(() => expect(imports()).toHaveLength(1));
    expect(imports()[0]).toMatchObject({
      text: 'хлеб\nмолоко 2 л\nчай',
      choices: [{ line: 1, pick: { productId: 'milk', variantId: null } }],
    });
  });

  it('a part of a composite line: takes its card and leaves the other parts as lines', async () => {
    const apple = productCard('apple', 'Яблоко', 'Apple', 'exact', {
      matchedVariant: cardVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp'),
    });
    search = (term) => (term === 'Ханикрисп' ? [apple] : []);
    review('тархун, ханикрисп 3 шт; чай');
    moveTo(edit('Тархун, Ханикрисп, Чай'), 'ханикрисп');
    fireEvent.click(await screen.findByRole('button', { name: /Яблоко \(Ханикрисп\)/ }));
    answers.push(report({}));
    press(/Импортировать/);
    await waitFor(() => expect(imports()).toHaveLength(1));
    expect(imports()[0]).toMatchObject({
      text: 'тархун\nханикрисп 3 шт\nчай',
      choices: [{ line: 1, pick: { productId: 'apple', variantId: 'honeycrisp' } }],
    });
  });

  it('an exact card of the whole line goes before the cards of its parts', async () => {
    const salt = productCard('salt', 'Соль, морская', 'Sea salt');
    search = (term) => (term === 'Соль, морская' ? [salt] : [milk]);
    review('соль, морская');
    edit('Соль, Морская');
    await screen.findByRole('button', { name: /^Соль, морская/ });
    expect(screen.queryByRole('button', { name: /^Молоко/ })).toBeNull();
  });

  it('another text lets the taken card go', async () => {
    search = (term) => (term === 'Молоко' ? [milk] : []);
    review('молоко');
    edit('Молоко');
    fireEvent.click(await screen.findByRole('button', { name: /^Молоко/ }));
    edit('Молоко', 'кефир');
    answers.push(report({}));
    press(/Импортировать/);
    await waitFor(() => expect(imports()).toHaveLength(1));
    expect(imports()[0].text).toBe('кефир');
    expect(imports()[0].choices).toBeUndefined();
  });

  it('a failed search says so, and the import stays available', async () => {
    search = () => Response.json({}, { status: 500 });
    review('молоко');
    edit('Молоко');
    expect(await screen.findByRole('button', { name: 'Проверить ещё раз' })).toBeVisible();
    expect(screen.getByRole('button', { name: /Импортировать/ })).toBeEnabled();
  });
});

describe('the report of an import', () => {
  it('shows what was added and stays open while a line waits', async () => {
    vi.useFakeTimers();
    answers.push(
      report({
        added: [{ id: 'milk', name: 'Молоко', category: 'Молочное', note: '2 л' }],
        unresolved: [issue('хлеб', { kind: 'similar', cards: [oatMilk] })],
      }),
      report({ added: [{ id: 'oat-milk', name: 'Овсяное молоко', category: 'Молочное' }] })
    );
    review('молоко 2 л\nхлеб');
    press(/Импортировать/);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText('Импорт выполнен частично')).toBeVisible();
    expect(screen.getByText('Молоко - 2 л')).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(onClose).not.toHaveBeenCalled();

    press(/^Овсяное молоко/);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText('Импорт завершён!')).toBeVisible();
    expect(imports()[1]).toMatchObject({
      text: 'хлеб',
      choices: [{ line: 0, pick: { productId: 'oat-milk', variantId: null } }],
    });
    expect(imports()[1].requestId).not.toBe(imports()[0].requestId);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('exact cards can only be taken, or the text changed', async () => {
    const second = productCard('milk-2', 'Молоко', 'Milk');
    await importText(
      'молоко',
      report({ unresolved: [issue('молоко', { kind: 'exact', cards: [milk, second] })] })
    );
    await screen.findByText('Выберите, что добавить');
    expect(screen.queryByRole('button', { name: 'Нет, это другой товар' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Добавить предложенные/ })).toBeNull();

    press('Изменить текст');
    fireEvent.change(screen.getByLabelText('Текст строки'), {
      target: { value: 'молоко топлёное' },
    });
    answers.push(report({ unresolved: [issue('молоко топлёное', { draft })] }));
    press('Проверить');
    await screen.findByText('молоко топлёное');
    // A changed text is a plain line again: no confirmation goes with it.
    expect(imports()[1]).toEqual({
      listId: 'list-1',
      requestId: expect.any(String),
      text: 'молоко топлёное',
    });
  });

  it('accepts all single suggestions with one press and never chooses between several', async () => {
    const variant = productCard('apple', 'Яблоко', 'Apple', 'exact', {
      matchedVariant: cardVariant('honeycrisp', 'Ханикрисп', 'Honeycrisp'),
    });
    await importText(
      'a\nb\nc',
      report({
        unresolved: [
          issue('овсяное', {
            line: 0,
            kind: 'similar',
            cards: [oatMilk],
            note: '1 л',
            addition: '1 л',
          }),
          issue('эппл', { line: 1, kind: 'exact', cards: [variant], draft }),
          issue('молочко', { line: 2, kind: 'similar', cards: [milk, oatMilk] }),
        ],
      })
    );
    answers.push(report({ added: [{ id: 'x' }, { id: 'y' }] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить предложенные: 2' }));
    await waitFor(() => expect(screen.queryByText('эппл')).toBeNull());
    expect(imports()[1]).toMatchObject({
      text: 'овсяное\nэппл',
      choices: [
        { line: 0, note: '1 л', pick: { productId: 'oat-milk', variantId: null } },
        { line: 1, pick: { productId: 'apple', variantId: 'honeycrisp' } },
      ],
    });
    expect(row('молочко')).toBeVisible();
  });

  it.each<[string, Partial<ImportIssue>, string | undefined]>([
    ['the version before `addition`', { note: '2 л, без лактозы' }, '2 л, без лактозы'],
    ['this version', { note: '2 л, без лактозы', addition: 'без лактозы' }, 'без лактозы'],
    ['this version, nothing added', { note: '2 л', addition: '' }, undefined],
  ])('takes the addition from an answer of %s', async (_name, answer, note) => {
    const cards = [oatMilk];
    await importText(
      'овсяное 2 л\nтархун 2 л',
      report({
        unresolved: [
          issue('овсяное 2 л', { line: 0, kind: 'similar', cards, ...answer }),
          issue('тархун 2 л', { line: 1, kind: 'new', draft, ...answer }),
        ],
      })
    );
    answers.push(report({}), report({}));
    fireEvent.click(await screen.findByRole('button', { name: /^Овсяное молоко/ }));
    await waitFor(() => expect(imports()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText('овсяное 2 л')).toBeNull());
    press('Создать');
    await waitFor(() => expect(imports()).toHaveLength(3));
    expect(imports().map(({ choices }) => choices?.[0].note)).toEqual([undefined, note, note]);
  });

  it('creates all drafts with one press, each with the confirmation of what was shown', async () => {
    const other = { nameRu: 'Чай', nameEn: 'Tea', categoryId: 'drinks' };
    await importText(
      'тархун\nчай',
      report({
        unresolved: [
          issue('тархун', {
            draft,
            category: 'Напитки',
            rejected: ['oat-milk'],
            note: '2',
            addition: '2',
          }),
          issue('чай', { line: 1, draft: other }),
        ],
      })
    );
    expect(await screen.findByText('Новый товар: Тархун (Напитки) - 2')).toBeVisible();
    answers.push(
      report({
        created: [
          { id: 'new-1', name: 'Тархун', category: 'Напитки' },
          { id: 'new-2', name: 'Чай', category: 'Напитки' },
        ],
      })
    );
    press('Создать 2 новых');
    await screen.findByText('Создано новых товаров:', { exact: false });
    expect(imports()[1].choices).toEqual([
      {
        line: 0,
        note: '2',
        draft,
        confirmation: { name: 'тархун', rejected: ['oat-milk'], draft },
      },
      { line: 1, draft: other, confirmation: { name: 'чай', rejected: [], draft: other } },
    ]);
  });

  it('a skipped line is not created with the others', async () => {
    await importText(
      'тархун\nчай',
      report({ unresolved: [issue('тархун', { draft }), issue('чай', { line: 1, draft })] })
    );
    await screen.findByText('Ждут решения: 2');
    fireEvent.click(within(row('чай')).getByRole('button', { name: 'Пропустить' }));
    expect(screen.queryByRole('button', { name: /Создать 2/ })).toBeNull();
    answers.push(report({ created: [{ id: 'new-1', name: 'Тархун', category: 'Напитки' }] }));
    press('Создать');
    await screen.findByText('Импорт завершён!');
    expect(imports()[1].text).toBe('тархун');
  });
});

describe('a composite line', () => {
  const composite = issue('молоко, тархун', { kind: 'split', parts: ['молоко', 'тархун'] });

  it('"these are different items": the parts become lines without a decision', async () => {
    await importText('молоко, тархун', report({ unresolved: [composite] }));
    answers.push(
      report({
        added: [{ id: 'milk', name: 'Молоко', category: 'Молочное' }],
        unresolved: [issue('тархун', { line: 1, draft })],
      })
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Это разные товары' }));
    expect(await screen.findByText('Новый товар: Тархун')).toBeVisible();
    expect(imports()[1].text).toBe('молоко\nтархун');
    expect(imports()[1].choices).toBeUndefined();
    expect(screen.queryByText('молоко, тархун')).toBeNull();
  });

  it('"this is one item": only says so, and the draft still needs its confirmation', async () => {
    await importText('молоко, тархун', report({ unresolved: [composite] }));
    answers.push(
      report({ unresolved: [issue('молоко, тархун', { single: true, draft })] }),
      report({ created: [{ id: 'new-1', name: 'Тархун', category: 'Напитки' }] })
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Это один товар' }));
    await screen.findByText('Новый товар: Тархун');
    expect(imports()[1].choices).toEqual([{ line: 0, single: true }]);
    press('Создать');
    await screen.findByText('Импорт завершён!');
    expect(imports()[2].choices).toEqual([
      {
        line: 0,
        single: true,
        draft,
        confirmation: { name: 'молоко, тархун', rejected: [], draft },
      },
    ]);
  });
});

describe('a paid parse starts only from a press', () => {
  it('rejected lines without a draft share one request, sent after the last decision', async () => {
    const similar = (text: string, line: number) =>
      issue(text, { line, kind: 'similar', cards: [oatMilk], rejected: ['old'] });
    await importText('a\nb', report({ unresolved: [similar('первое', 0), similar('второе', 1)] }));
    await screen.findByText('первое');
    fireEvent.click(within(row('первое')).getByRole('button', { name: 'Нет, это другой товар' }));
    expect(within(row('первое')).getByText('Новый товар, ждёт разбора')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Разобрать строки: 1' })).toBeEnabled();
    expect(imports()).toHaveLength(1);

    answers.push(
      report({ unresolved: [issue('первое', { draft }), issue('второе', { line: 1, draft })] })
    );
    fireEvent.click(within(row('второе')).getByRole('button', { name: 'Нет, это другой товар' }));
    await screen.findByRole('button', { name: 'Создать 2 новых' });
    const rejected = ['old', 'oat-milk'];
    expect(imports()[1]).toMatchObject({
      text: 'первое\nвторое',
      choices: [
        { line: 0, confirmation: { name: 'первое', rejected } },
        { line: 1, confirmation: { name: 'второе', rejected } },
      ],
    });
  });

  it('an unknown outcome is shown and parsed again only on "Parse again", as a new request', async () => {
    const message = 'Неизвестно, завершился ли разбор';
    vi.useFakeTimers();
    answers.push(
      report({
        unresolved: [
          issue('тархун', { kind: 'unknown', message, addition: '2' }),
          issue('чай', { line: 1, kind: 'unavailable', message: 'Разбор сейчас недоступен' }),
        ],
      }),
      report({ unresolved: [issue('тархун', { draft })] })
    );
    review('тархун 2\nчай');
    press(/Импортировать/);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.getByText('Разбор сейчас недоступен')).toBeVisible();
    expect(imports()).toHaveLength(1);

    press('Разобрать ещё раз');
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(imports()).toHaveLength(2);
    expect(imports()[1].text).toBe('тархун\nчай');
    expect(imports()[1].requestId).not.toBe(imports()[0].requestId);
    expect(screen.getByText('Новый товар: Тархун')).toBeVisible();
  });

  it('after a lost answer the window does not repeat by itself, and repeats the same request', async () => {
    vi.useFakeTimers();
    answers.push(lost, lost, report({ unresolved: [issue('тархун', { draft })] }));
    review('тархун');
    press(/Импортировать/);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(imports()).toHaveLength(1);
    expect(screen.getByText('Неизвестно, завершился ли разбор.')).toBeVisible();
    expect(screen.getByRole('listitem')).toHaveTextContent('Тархун');

    press(/Разобрать ещё раз/);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(imports()).toHaveLength(2);
    press(/Разобрать ещё раз/);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(new Set(imports().map(({ requestId }) => requestId)).size).toBe(1);
    expect(screen.getByText('Новый товар: Тархун')).toBeVisible();
  });

  it('a lost answer to another text does not lend its id to a new one', async () => {
    await importText('тархун', lost);
    await screen.findByText('Неизвестно, завершился ли разбор.');
    press('Назад к тексту');
    expect(field().value).toBe('тархун');
    review('чай');
    expect(screen.queryByText('Неизвестно, завершился ли разбор.')).toBeNull();
    answers.push(report({}));
    press(/Импортировать/);
    await screen.findByText('Импорт завершён!');
    expect(imports()[1].requestId).not.toBe(imports()[0].requestId);
  });

  it('a lost answer to a decision keeps the line, and the same press has the same id', async () => {
    await importText('тархун', report({ unresolved: [issue('тархун', { draft })] }));
    answers.push(lost, report({ created: [{ id: 'new', name: 'Тархун', category: 'Напитки' }] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Создать' }));
    await screen.findByText('Неизвестно, завершился ли разбор.');
    press('Создать');
    await screen.findByText('Импорт завершён!');
    expect(imports()[2]).toEqual(imports()[1]);
  });

  const confirm = () => screen.getByRole('button', { name: /Импортировать|Разобрать ещё раз/ });
  const refusal = (status: number, code?: string) => () =>
    Response.json(
      { error: 'Отказ', code },
      { status, headers: { [LOCALIZED_API_ERROR_HEADER]: LOCALIZED_API_ERROR_VALUE } }
    );
  it.each([
    ['500, which does not say whether the step was written', [refusal(500)], true],
    ['a lost answer and then a refusal', [lost, refusal(429)], true],
    ['a lost answer and then a search failure', [lost, refusal(503, 'IMPORT_SEARCH_FAILED')], true],
    ['a lost answer and then an AI-only failure', [lost, refusal(503, 'IMPORT_AI_FAILED')], false],
    ['an unconfirmed AI outcome', [refusal(503, 'IMPORT_AI_UNKNOWN')], true],
    ['a refusal', [refusal(429)], false],
    ['a lost answer and then an id that is not accepted', [lost, refusal(409)], false],
  ])('the next press after %s', async (_name, before, same) => {
    await importText('тархун', before[0]);
    for (const answer of [...before.slice(1), report({})]) {
      await waitFor(() => expect(confirm()).toBeEnabled());
      answers.push(answer);
      fireEvent.click(confirm());
      await waitFor(() => expect(answers).toEqual([]));
    }
    await screen.findByText('Импорт завершён!');
    const ids = imports().map(({ requestId }) => requestId);
    expect(ids).toHaveLength(before.length + 1);
    expect(ids.at(-1) === ids[0]).toBe(same);
  });

  it('the line number tells apart lines with one text and different notes', async () => {
    const milkLine = (line: number, note: string) =>
      issue('молоко', { line, addition: note, kind: 'similar', cards: [oatMilk] });
    await importText(
      'молоко 1 л\nмолоко 2 л',
      report({ unresolved: [milkLine(0, '1 л'), milkLine(1, '2 л')] })
    );
    answers.push(report({ unresolved: [milkLine(1, '2 л')] }), report({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить предложенные: 2' }));
    await waitFor(() => expect(imports()).toHaveLength(2));
    const pick = { productId: 'oat-milk', variantId: null };
    expect(imports()[1]).toMatchObject({
      text: 'молоко\nмолоко',
      choices: [
        { line: 0, note: '1 л', pick },
        { line: 1, note: '2 л', pick },
      ],
    });
    // Only the second one is still open, and the next step takes its note.
    await screen.findByText('Ждут решения: 1');
    fireEvent.click(await screen.findByRole('button', { name: /^Овсяное молоко/ }));
    await waitFor(() => expect(imports()).toHaveLength(3));
    expect(imports()[2].choices).toEqual([{ line: 0, note: '2 л', pick }]);
  });

  it('a double press sends one request', async () => {
    await importText('тархун', report({ unresolved: [issue('тархун', { draft })] }));
    const create = await screen.findByRole('button', { name: 'Создать' });
    answers.push(report({ created: [{ id: 'new', name: 'Тархун', category: 'Напитки' }] }));
    act(() => {
      fireEvent.click(create);
      fireEvent.click(create);
    });
    await screen.findByText('Импорт завершён!');
    expect(imports()).toHaveLength(2);
  });
});

describe('pictures of created products', () => {
  it('offers one for each, asks only on a press, and does not close by itself', async () => {
    vi.useFakeTimers();
    answers.push(() =>
      Response.json({
        results: {
          added: [{ id: 'new', name: 'Тархун', category: 'Напитки' }],
          created: [{ id: 'new', name: 'Тархун', category: 'Напитки' }],
          unresolved: [],
          emojiOffer: { scope: 'import-token', available: true, reason: null },
        },
      })
    );
    review('тархун');
    press(/Импортировать/);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(
      screen.getByText(
        'Этих товаров раньше не было в вашем каталоге: Тархун. Сгенерировать для них картинки?'
      )
    ).toBeVisible();
    expect(screen.getByText('Добавлено товаров:', { exact: false })).toHaveTextContent('1');
    expect(onClose).not.toHaveBeenCalled();
    expect(pictures()).toEqual([]);
    press('Сгенерировать');
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(pictures()).toEqual([{ scope: 'import-token', productId: 'new' }]);
    press('Не сейчас');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
