import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { resetPersonalPicture, usePersonalPicture } from '@/store/personalPicture';
import { renderWithIntl } from '@/test/intl';
import { productCard } from '@/test/product-cards';
import AddProductModal from './AddProductModal';

// The screens of personal pictures (AGE-2098, AC-13 and the screen parts of AC-10 and AC-14). The
// routes are faked here; what their answers mean is pinned by the route and database tests.

const mocks = vi.hoisted(() => ({
  router: { push: vi.fn(), refresh: vi.fn() },
  session: { user: { id: 'user-1' } } as { user: { id: string } } | null,
  reduce: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: mocks.session, status: 'authenticated' }),
}));
vi.mock('@/hooks/useListsQuery', () => ({ useActiveList: () => ({ activeListId: 'list-1' }) }));
vi.mock('@/lib/reduce-model-photo', () => ({ reduceModelPhoto: mocks.reduce }));

const TOKEN = 'a'.repeat(43);
/** As the server writes a draft: the address is of its own token. */
const draftOf = (over: { token?: string; [key: string]: unknown } = {}) => ({
  token: TOKEN,
  imageUrl: `/api/personal-emoji/${over.token ?? TOKEN}`,
  name: 'Манговый соус',
  source: 'text',
  expiresAt: '2027-01-02T10:00:00.000Z',
  ...over,
});
type Draft = ReturnType<typeof draftOf>;
type State = {
  enabled: boolean;
  draft: Draft | null;
  attempts: { limit: number; left: number } | null;
  usedUp: { code: string; message: string; until: string } | null;
};
type Step = () => Response | Promise<Response>;

let server: State;
let posts: Step[];
let outcomes: Step[];
let saves: Step[];
let sent: { url: string; form?: FormData; body?: Record<string, unknown> }[];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refusal =
  (status: number, code: string, more: object = {}) =>
  () =>
    json({ code, error: 'server text in another language', ...more }, status);
const stored =
  (draft: Draft = draftOf()) =>
  () => {
    server.draft = draft;
    return json({ outcome: 'stored', picture: { state: 'draft', draft } });
  };
const lost: Step = () => Promise.reject(new TypeError('Failed to fetch'));
const savedProduct: Step = () => {
  server.draft = null;
  return json({ product: { id: 'p1', name: 'Манговый соус' }, alreadySaved: false });
};
/** An answer that the test sends when it wants to. */
function held() {
  let release!: (step: Step) => void;
  const promise = new Promise<Response>((resolve) => {
    release = (step) => resolve(step() as Response);
  });
  return { step: (() => promise) as Step, release };
}
const requests = (path: string) => sent.filter(({ url }) => url === path);
const pressed = () => requests('/api/personal-emoji').filter(({ form }) => form);
const asked = () => requests('/api/personal-emoji/outcome');
const savedCalls = () => requests('/api/personal-emoji/save');

beforeEach(() => {
  resetPersonalPicture();
  mocks.session = { user: { id: 'user-1' } };
  mocks.router.refresh.mockReset();
  mocks.reduce.mockReset().mockResolvedValue({ blob: new Blob(['photo'], { type: 'image/jpeg' }) });
  server = { enabled: true, draft: null, attempts: { limit: 10, left: 7 }, usedUp: null };
  posts = [];
  outcomes = [];
  saves = [];
  sent = [];
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: () => 'blob:chosen', revokeObjectURL: vi.fn() })
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({
        url,
        ...(init?.body instanceof FormData && { form: init.body }),
        ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) }),
      });
      if (url.startsWith('/api/search')) return json([]);
      if (url === '/api/personal-emoji') {
        return init?.method === 'POST' ? posts.shift()!() : json(server);
      }
      if (url === '/api/personal-emoji/outcome') return outcomes.shift()!();
      if (url === '/api/personal-emoji/save') return saves.shift()!();
      if (url === '/api/lists/list-1/items') return json({ createdItems: [{ id: 'item' }] });
      throw new Error(`unexpected fetch ${url}`);
    })
  );
});
/** Everything a request of a press carried, the bytes of the photo too. */
const fieldsOf = async (form: FormData) =>
  JSON.stringify(
    await Promise.all(
      [...form.entries()].map(async ([key, value]) => [
        key,
        typeof value === 'string' ? value : [...new Uint8Array(await value.arrayBuffer())],
      ])
    )
  );
afterEach(async () => {
  // In every test of this file: the server pays an id once, so it never goes out with other fields.
  const byId = new Map<unknown, Set<string>>();
  for (const { form } of sent) {
    if (!form) continue;
    const id = form.get('id');
    byId.set(id, (byId.get(id) ?? new Set()).add(await fieldsOf(form)));
  }
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [id, bodies] of byId) expect([...bodies], `bodies of the id ${id}`).toHaveLength(1);
});

const onSuccess = vi.fn();
const onClose = vi.fn();
function view(isOpen: boolean, client: QueryClient, categoryId = 'dairy') {
  return (
    <QueryClientProvider client={client}>
      <AddProductModal
        categoryId={categoryId}
        categoryName="Молочное"
        isOpen={isOpen}
        onClose={onClose}
        onSuccess={onSuccess}
      />
    </QueryClientProvider>
  );
}
function open(locale: Locale = 'ru') {
  onSuccess.mockReset();
  onClose.mockReset();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = renderWithIntl(view(true, client), { locale });
  return {
    close: () => rendered.rerender(view(false, client)),
    reopen: (categoryId?: string) => rendered.rerender(view(true, client, categoryId)),
  };
}

const ru = messages.ru.catalog.personalPicture;
const button = (name: string | RegExp) => screen.queryByRole('button', { name });
const tap = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const enter = async (name: string | RegExp = ru.entry) =>
  fireEvent.click(await screen.findByRole('button', { name }));
// By role, so that the hidden field of the form for a new item is not counted.
const nameField = (label: string = ru.nameLabel) =>
  screen.getByRole('textbox', { name: label }) as HTMLInputElement;
const typeName = (value: string, label?: string) =>
  fireEvent.change(nameField(label), { target: { value } });
const createByName = async (value = 'Манговый соус') => {
  await enter();
  typeName(value);
  tap(ru.create);
};
const choosePhoto = async () => {
  tap(ru.byPhoto);
  await act(async () => {
    fireEvent.change(screen.getByTestId('personal-photo-file'), {
      target: { files: [new File(['x'], 'IMG_secret_name.jpg', { type: 'image/jpeg' })] },
    });
  });
};
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const alertText = () =>
  screen
    .getAllByRole('alert')
    .map((one) => one.textContent)
    .join(' ');

describe('the way into the pictures', () => {
  it('shows nothing and leaves the window as it was while the switch is off', async () => {
    server = { enabled: false, draft: null, attempts: null, usedUp: null };
    open();
    await waitFor(() => expect(requests('/api/personal-emoji')).toHaveLength(1));
    await act(async () => undefined);
    expect(button(ru.entry)).toBeNull();
    expect(button(ru.entryDraft)).toBeNull();
    expect(screen.queryByText(ru.loadFailed)).toBeNull();
  });

  it('carries the typed name into the form and sends nothing before the button', async () => {
    open();
    fireEvent.change(screen.getByLabelText('Название товара'), { target: { value: 'Соус' } });
    await enter();
    expect(nameField()).toHaveValue('Соус');
    await choosePhoto();
    expect(pressed()).toEqual([]);
    expect(screen.getByText(/ClickMoji не хранит фото/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Условия платного тарифа Google' })).toHaveAttribute(
      'href',
      'https://ai.google.dev/gemini-api/terms'
    );
  });

  const fails = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ code: 'personal_request_failed' }, 500))
    );

  it('leaves the window as it was after a failure, when nothing has offered pictures yet', async () => {
    fails();
    open();
    await act(async () => undefined);
    await waitFor(() => expect(usePersonalPicture.getState().infoFailed).toBe(true));
    expect(screen.queryByText(ru.loadFailed)).toBeNull();
    expect(button(ru.retry)).toBeNull();
    expect(screen.getByRole('dialog')).not.toHaveClass('modal-panel-large-text');
  });

  it('says that the pictures could not be checked once an earlier answer offered them', async () => {
    const window_ = open();
    await screen.findByRole('button', { name: ru.entry });
    window_.close();
    fails();
    window_.reopen();
    expect(await screen.findByText(ru.loadFailed)).toBeVisible();
    expect(button(ru.retry)).toBeVisible();
  });

  it('does not ask for a signed out person', async () => {
    mocks.session = null;
    open();
    await act(async () => undefined);
    expect(requests('/api/personal-emoji')).toEqual([]);
  });
});

describe('a press', () => {
  it('sends the name once for a double tap and shows the draft with its attempts', async () => {
    const answer = held();
    posts = [answer.step];
    open();
    await enter();
    typeName('Манговый соус');
    const create = screen.getByRole('button', { name: ru.create });
    const form = create.closest('form')!;
    // Two taps before the screen has changed.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(pressed()).toHaveLength(1);
    expect(screen.getAllByText(ru.drawing)).toHaveLength(2);
    expect(nameField()).toHaveAttribute('readonly');
    expect(button(ru.byPhoto)).toBeDisabled();

    server.attempts = { limit: 10, left: 6 };
    await act(async () => answer.release(stored()));
    expect(await screen.findByRole('button', { name: ru.save })).toBeVisible();
    // The picture itself, not through the image optimizer, which keeps what it has shown.
    const source = screen.getByRole('img', { name: 'Манговый соус' }).getAttribute('src')!;
    expect(new URL(source, 'http://localhost').pathname).toBe(`/api/personal-emoji/${TOKEN}`);
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent(ru.ready);
    expect(await screen.findByText(/осталось: 6 из 10/)).toBeVisible();
    expect(screen.getByText(ru.anotherCost)).toBeVisible();
    const form0 = pressed()[0].form!;
    expect(form0.get('form')).toBe('text');
    expect(form0.get('categoryId')).toBe('dairy');
    expect(form0.get('name')).toBe('Манговый соус');
  });

  it('asks for the outcome with the same id after a lost answer and never presses again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    posts = [lost];
    outcomes = [lost, refusal(500, 'personal_request_failed'), stored()];
    open();
    await createByName();
    await waitFor(() => expect(screen.getAllByText(ru.checking)).toHaveLength(2));
    await later(1_000);
    await later(3_000);
    await later(8_000);
    expect(await screen.findByRole('button', { name: ru.save })).toBeVisible();
    expect(pressed()).toHaveLength(1);
    expect(asked()).toHaveLength(3);
    const id = pressed()[0].form!.get('id');
    expect(asked().map(({ form }) => form!.get('id'))).toEqual([id, id, id]);
    expect(asked()[0].form!.get('name')).toBe('Манговый соус');
  });

  it('keeps the fields locked while the outcome is unknown and lets the person check again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    posts = [lost];
    outcomes = [lost, lost, lost, stored()];
    open();
    await createByName();
    await later(12_000);
    expect(await screen.findByRole('button', { name: ru.check })).toBeVisible();
    expect(alertText()).toContain(ru.unknownOutcome);
    expect(nameField()).toHaveAttribute('readonly');
    expect(button(ru.create)).toBeNull();
    tap(ru.check);
    await later(1);
    expect(await screen.findByRole('button', { name: ru.save })).toBeVisible();
    expect(pressed()).toHaveLength(1);
  });

  it('asks again while the picture is being drawn, then says what to do', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const running = () => json({ outcome: 'running' }, 202);
    posts = [running];
    outcomes = Array.from({ length: 31 }, () => running);
    open();
    await createByName();
    await later(150_000);
    expect(await screen.findByRole('button', { name: ru.check })).toBeVisible();
    expect(asked()).toHaveLength(30);
    expect(alertText()).toContain(ru.stillRunning);
    expect(pressed()).toHaveLength(1);
  });

  it('goes on while the window is closed and shows the picture when it is opened again', async () => {
    const answer = held();
    posts = [answer.step];
    const window_ = open();
    await createByName();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(onClose).toHaveBeenCalled();
    window_.close();
    expect(screen.queryByRole('dialog')).toBeNull();
    window_.reopen();
    expect(await screen.findByRole('button', { name: ru.entryRunning })).toBeVisible();
    await act(async () => answer.release(stored()));
    await enter(ru.entryDraft);
    expect(screen.getByRole('button', { name: ru.save })).toBeVisible();
    expect(pressed()).toHaveLength(1);
  });

  it('forgets everything of an account that has signed out and drops its late answers', async () => {
    const answer = held();
    posts = [answer.step];
    usePersonalPicture.getState().observeOwner('user-1');
    open();
    await enter();
    await choosePhoto();
    tap(ru.create);
    act(() => usePersonalPicture.getState().observeOwner(null));
    const before = sent.length;
    await act(async () => answer.release(stored()));
    const memory = usePersonalPicture.getState();
    expect(memory.press).toBeNull();
    expect(memory.form.photo).toBeNull();
    expect(memory.info).toBeNull();
    expect(sent).toHaveLength(before);
    expect(button(ru.save)).toBeNull();
  });

  it('says to sign in when the session is over', async () => {
    posts = [() => json({ error: 'no' }, 401)];
    open();
    await createByName();
    expect(await screen.findByText(ru.errors.signed_out)).toBeVisible();
    expect(nameField()).toHaveValue('Манговый соус');
    expect(asked()).toEqual([]);
  });

  it('sends a photo with its hint and a name of our own', async () => {
    posts = [stored(draftOf({ source: 'photo', name: '' }))];
    open();
    await enter();
    await choosePhoto();
    fireEvent.change(screen.getByLabelText(ru.hintLabel), {
      target: { value: ' красная крышка ' },
    });
    await act(async () => tap(ru.create));
    const form = pressed()[0].form!;
    expect([...form.keys()].sort()).toEqual(['categoryId', 'form', 'hint', 'id', 'photo']);
    expect((form.get('photo') as File).name).toBe('photo.jpg');
    expect(form.get('hint')).toBe('красная крышка');
    // After a photo the name is typed before saving.
    const result = await screen.findByLabelText(ru.resultNameLabel);
    expect(result).toHaveValue('');
    expect(screen.getByText(ru.nameNeeded)).toBeVisible();
    expect(screen.getByRole('button', { name: ru.save })).toBeDisabled();
    fireEvent.change(result, { target: { value: 'Соус' } });
    expect(screen.getByRole('button', { name: ru.save })).toBeEnabled();
  });

  it('draws another variant as a new press with a new id from the same photo', async () => {
    posts = [
      stored(draftOf({ source: 'photo', name: '' })),
      stored(draftOf({ source: 'photo', name: '' })),
    ];
    open();
    await enter();
    await choosePhoto();
    await act(async () => tap(ru.create));
    await act(async () => tap(ru.another));
    const [first, second] = pressed().map(({ form }) => form!);
    expect(second.get('id')).not.toBe(first.get('id'));
    expect(second.get('photo')).toEqual(first.get('photo'));
    expect(mocks.reduce).toHaveBeenCalledTimes(1);
  });

  it('asks for the photo again when the draft was made before this window', async () => {
    server.draft = draftOf({ source: 'photo', name: '' });
    open();
    await enter(ru.entryDraft);
    await act(async () => tap(ru.another));
    expect(screen.getByText(ru.errors.need_photo)).toBeVisible();
    expect(screen.getByRole('button', { name: ru.byPhoto })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(pressed()).toEqual([]);
  });
});

/** No record of the press: the answer of /outcome that says nothing about the first request. */
const notThere = refusal(409, 'personal_press_invalid');
const stillDrawn: Step = () => json({ outcome: 'running' }, 202);
const signedOut: Step = () => json({ error: 'no' }, 401);
const many = (step: Step, times = 40) => Array.from({ length: times }, () => step);
const idsOf = (calls: typeof sent) => calls.map(({ form }) => form!.get('id'));
const ids = () => idsOf(pressed());
const warning = () => screen.queryByText(ru.lastUnknown);
const back = () => button(ru.changeOrRetry);
const locked = () => {
  expect(nameField()).toHaveAttribute('readonly');
  expect(button(ru.byPhoto)).toBeDisabled();
  expect(button(ru.byName)).toBeDisabled();
  expect(warning()).toBeNull();
};
/** To the end of the questions about a press whose answer was lost. */
const patience = () => later(12_000);
const closeAndOpen = async (opened: ReturnType<typeof open>, category: string, entry: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
  opened.close();
  opened.reopen(category);
  await enter(entry);
};

describe('a press whose answer was lost', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    posts = [lost];
  });
  const giveUp = async () => {
    outcomes = many(notThere, 3);
    const opened = open();
    await createByName();
    await patience();
    return opened;
  };
  const turnBack = async () => {
    const opened = await giveUp();
    tap(ru.changeOrRetry);
    return opened;
  };

  it('goes on asking while the reservation is still on its way, with one press and one id', async () => {
    outcomes = [notThere, notThere, stillDrawn, stored()];
    open();
    await createByName();
    await later(30_000);
    expect(await screen.findByRole('button', { name: ru.save })).toBeVisible();
    expect(pressed()).toHaveLength(1);
    expect(asked()).toHaveLength(4);
    expect(new Set([...ids(), ...idsOf(asked())]).size).toBe(1);
  });

  it('asks as after a lost answer and opens nothing by itself', async () => {
    await giveUp();
    expect(asked()).toHaveLength(3);
    expect(alertText()).toContain(ru.unknownOutcome);
    expect(screen.getByRole('button', { name: ru.check })).toBeEnabled();
    expect(back()).toBeEnabled();
    locked();
  });

  it.each([120_000, -120_000])('takes no time for a proof, clock moved by %i ms', async (by) => {
    outcomes = many(notThere);
    open();
    await createByName();
    // The answer is lost already when the clock moves.
    await later(10);
    vi.setSystemTime(Date.now() + by);
    await later(1_000);
    locked();
    await patience();
    locked();
    expect(pressed()).toHaveLength(1);
  });

  it('keeps the press for as long as the person only checks', async () => {
    outcomes = many(notThere, 100);
    open();
    await createByName();
    for (let round = 0; round < 20; round += 1) {
      await later(3 * 60_000);
      tap(ru.check);
    }
    await patience();
    locked();
    expect(pressed()).toHaveLength(1);
  });

  it('never goes back from running', async () => {
    posts = [stillDrawn];
    outcomes = [...many(stillDrawn, 18), ...many(notThere, 12)];
    open();
    await createByName();
    await later(150_000);
    expect(alertText()).toContain(ru.stillRunning);
    expect(back()).toBeNull();
    locked();
  });

  it('stays running through no record, a lost and a refused question and a closed window', async () => {
    outcomes = [stillDrawn, notThere, lost, signedOut];
    const opened = open();
    await createByName();
    await later(20_000);
    const running = () => {
      expect(alertText()).toContain(ru.stillRunning);
      expect(screen.queryByText(ru.unknownOutcome)).toBeNull();
      expect(back()).toBeNull();
      locked();
    };
    expect(screen.getByText(ru.errors.signed_out)).toBeVisible();
    running();
    outcomes = [notThere, lost, ...many(notThere, 30)];
    tap(ru.check);
    await later(150_000);
    running();
    await closeAndOpen(opened, 'sauces', ru.title);
    running();
    expect(pressed()).toHaveLength(1);
  });

  it.each([
    ['401', signedOut],
    ['403 of a guest', refusal(403, 'GUEST_ACCOUNT')],
  ])('keeps the press when a question gets %s', async (_, answer) => {
    outcomes = [answer, stored()];
    open();
    await createByName();
    await later(1_000);
    expect(await screen.findByText(ru.errors.signed_out)).toBeVisible();
    locked();
    expect(button(ru.create)).toBeNull();
    tap(ru.check);
    await later(1);
    expect(await screen.findByRole('button', { name: ru.save })).toBeVisible();
    expect(screen.queryByText(ru.errors.signed_out)).toBeNull();
    expect(pressed()).toHaveLength(1);
  });

  it('opens the fields on request, sends nothing and says what is not known', async () => {
    await giveUp();
    const before = sent.length;
    screen.getByRole('button', { name: ru.changeOrRetry }).focus();
    tap(ru.changeOrRetry);
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    expect(nameField()).not.toHaveAttribute('readonly');
    expect(button(ru.byPhoto)).toBeEnabled();
    expect(button(ru.create)).toBeEnabled();
    expect(button(ru.check)).toBeNull();
    expect(warning()).toBeVisible();
    await later(60_000);
    expect(sent).toHaveLength(before);
  });

  it.each([
    ['stored', stored()],
    ['running', stillDrawn],
  ])('repeats the same data with the same id when the first request is %s', async (_, answer) => {
    posts = [lost, answer];
    await turnBack();
    outcomes = [stored()];
    tap(ru.create);
    await later(5_000);
    expect(await screen.findByRole('button', { name: ru.save })).toBeVisible();
    expect(ids()).toEqual([ids()[0], ids()[0]]);
    expect(warning()).toBeNull();
  });

  it('takes the same words with other blanks for the same words', async () => {
    posts = [lost, stored()];
    await turnBack();
    typeName('  Манговый \u00a0 соус ');
    await act(async () => tap(ru.create));
    expect(ids()[1]).toBe(ids()[0]);
  });

  it('gives other words a new id, after the warning', async () => {
    posts = [lost, stored()];
    await turnBack();
    typeName('Другой соус');
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.create));
    expect(ids()[1]).not.toBe(ids()[0]);
    expect(warning()).toBeNull();
  });

  it('gives another category a new id, after a warning that stayed with the window closed', async () => {
    posts = [lost, stored()];
    const opened = await turnBack();
    await closeAndOpen(opened, 'sauces', ru.entry);
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.create));
    expect(ids()[1]).not.toBe(ids()[0]);
  });

  it.each([
    ['the same photo chosen again', 'photo', 'крышка', true],
    ['another photo', 'other', 'крышка', false],
    ['another hint', null, 'банка', false],
    ['nothing changed', null, 'крышка', true],
    ['the same hint with other blanks', null, ' \u00a0крышка  ', true],
  ])('by a photo: %s', async (_, chosen, hint, same) => {
    const hintField = () => screen.getByLabelText(ru.hintLabel);
    posts = [lost, stored(draftOf({ source: 'photo', name: '' }))];
    outcomes = many(notThere, 3);
    open();
    await enter();
    await choosePhoto();
    fireEvent.change(hintField(), { target: { value: 'крышка' } });
    tap(ru.create);
    await patience();
    tap(ru.changeOrRetry);
    if (chosen) {
      // A new file object, as a browser makes one for every choice.
      mocks.reduce.mockResolvedValueOnce({ blob: new Blob([chosen], { type: 'image/jpeg' }) });
      await act(async () => {
        fireEvent.change(screen.getByTestId('personal-photo-file'), {
          target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] },
        });
      });
      await later(10);
    }
    fireEvent.change(hintField(), { target: { value: hint } });
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.create));
    expect(ids()[1] === ids()[0]).toBe(same);
  });

  it('gives the other form a new id', async () => {
    posts = [lost, stored(draftOf({ source: 'photo', name: '' }))];
    await turnBack();
    await choosePhoto();
    await act(async () => tap(ru.create));
    expect(ids()[1]).not.toBe(ids()[0]);
  });

  it.each([
    ['busy', refusal(503, 'ai_busy')],
    ['an exact card', refusal(409, 'personal_exact_card', { cards: [] })],
    ['the hourly limit', () => json({ error: 'Too many' }, 429)],
    ['signed out', signedOut],
    ['no key', refusal(503, 'personal_google_unavailable')],
    ['no longer valid', refusal(409, 'personal_press_invalid')],
  ])('keeps the warning and the id when the repeat is refused: %s', async (_, answer) => {
    posts = [lost, answer, stored()];
    await turnBack();
    await act(async () => tap(ru.create));
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.create));
    expect(new Set(ids()).size).toBe(1);
    expect(ids()).toHaveLength(3);
  });

  it.each([
    ['a counted refusal', refusal(422, 'personal_refused_by_rules', { counted: true })],
    [
      'a failure that was not counted',
      refusal(503, 'personal_google_unavailable', { counted: false }),
    ],
    ['a failed call', () => json({ outcome: 'failed', counted: true })],
  ])('forgets the unknown press after %s', async (_, answer) => {
    posts = [lost, answer, stored()];
    await turnBack();
    await act(async () => tap(ru.create));
    expect(warning()).toBeNull();
    await act(async () => tap(ru.create));
    expect(ids()[2]).not.toBe(ids()[0]);
  });

  it.each([
    ['stored', stored()],
    ['failed', () => json({ outcome: 'failed', counted: false })],
  ])('frees the fields and forgets the doubt when a check says %s', async (_, answer) => {
    await giveUp();
    outcomes = [answer];
    tap(ru.check);
    await later(1);
    expect(warning()).toBeNull();
    expect(back()).toBeNull();
    expect(button(ru.check)).toBeNull();
  });

  it('keeps the data for the repeat when the old draft is saved first', async () => {
    server.draft = draftOf();
    posts = [lost, stored()];
    saves = [savedProduct];
    outcomes = many(notThere, 3);
    const opened = open();
    await enter(ru.entryDraft);
    tap(ru.another);
    await patience();
    await act(async () => tap(ru.save));
    tap(ru.done);
    await closeAndOpen(opened, 'dairy', ru.title);
    tap(ru.changeOrRetry);
    expect(nameField()).toHaveValue('Манговый соус');
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.create));
    expect(ids()[1]).toBe(ids()[0]);
  });

  it('keeps the form when a draft is saved after the fields were opened', async () => {
    server.draft = draftOf();
    posts = [lost, stored()];
    saves = [savedProduct];
    outcomes = many(notThere, 3);
    const opened = open();
    await enter(ru.entryDraft);
    tap(ru.another);
    await patience();
    tap(ru.changeOrRetry);
    expect(warning()).toBeVisible();
    expect(screen.queryByText(ru.anotherCost)).toBeNull();
    await act(async () => tap(ru.save));
    tap(ru.done);
    await closeAndOpen(opened, 'dairy', ru.entry);
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.create));
    expect(ids()[1]).toBe(ids()[0]);
  });

  it('repeats another variant of the draft with the same id', async () => {
    server.draft = draftOf();
    posts = [lost, stored()];
    outcomes = many(notThere, 3);
    open();
    await enter(ru.entryDraft);
    tap(ru.another);
    await patience();
    tap(ru.changeOrRetry);
    expect(button(ru.save)).toBeEnabled();
    expect(warning()).toBeVisible();
    await act(async () => tap(ru.another));
    expect(ids()[1]).toBe(ids()[0]);
    expect(warning()).toBeNull();
  });

  it.each([
    ['the switch is off', { enabled: false, attempts: null }],
    ['no attempt is left', { attempts: { limit: 10, left: 0 } }],
    [
      'the share is used up',
      { usedUp: { code: 'personal_share_used_up', message: 'no', until: '2027-01-01T00:00:00Z' } },
    ],
  ])('offers no way back while %s', async (_, state) => {
    outcomes = many(notThere, 3);
    server.draft = draftOf();
    open();
    await enter(ru.entryDraft);
    tap(ru.another);
    server = { ...server, ...state };
    await patience();
    expect(back()).toBeNull();
    expect(button(ru.check)).toBeEnabled();
    expect(button(ru.save)).toBeEnabled();
  });
});

// The same words written with other blanks are the same words: the screen shows them as one.
describe('the same data goes again with the same id', () => {
  const RAW = ' \u00a0Манговый  \u00a0\n соус  ';
  const HINT = '  красная \u00a0 крышка ';
  const NEWER = 'b'.repeat(43);
  const oldDraft = draftOf({ name: 'Старый соус' });
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));

  const onDraftScreen = () => {
    if (!button(ru.change) && button(ru.entryDraft)) tap(ru.entryDraft);
  };
  const onForm = () => {
    if (button(ru.change)) tap(ru.change);
  };
  const loseAndGoOn = async () => {
    outcomes = many(notThere, 3);
    await patience();
    tap(ru.changeOrRetry);
  };

  it('after «Another variant» of a name with two spaces and a look at the form (Poco)', async () => {
    server.draft = draftOf();
    posts = [lost, stored()];
    open();
    await enter(ru.entryDraft);
    typeName('Манговый  соус', ru.resultNameLabel);
    tap(ru.another);
    await loseAndGoOn();
    onForm();
    await act(async () => tap(ru.create));
    expect(ids()[1]).toBe(ids()[0]);
    expect(pressed()[1].form!.get('name')).toBe(pressed()[0].form!.get('name'));
    expect(pressed()[0].form!.get('name')).toBe('Манговый соус');
  });

  it('counts a name of blanks only as no name', async () => {
    open();
    await enter();
    typeName(' \u00a0 ');
    expect(button(ru.create)).toBeDisabled();
    fireEvent.submit(screen.getByRole('button', { name: ru.create }).closest('form')!);
    await later(1);
    expect(pressed()).toEqual([]);
  });

  type From = 'name' | 'photo' | 'another' | 'another, typed' | 'another, photo';
  const firstPress: Record<From, () => Promise<unknown>> = {
    name: async () => {
      server.draft = oldDraft;
      posts = [lost];
      const opened = open();
      await enter(ru.entryDraft);
      tap(ru.change);
      typeName(RAW);
      tap(ru.create);
      return opened;
    },
    photo: async () => {
      server.draft = oldDraft;
      posts = [lost];
      const opened = open();
      await enter(ru.entryDraft);
      tap(ru.change);
      await choosePhoto();
      fireEvent.change(screen.getByLabelText(ru.hintLabel), { target: { value: HINT } });
      tap(ru.create);
      return opened;
    },
    another: async () => {
      server.draft = draftOf({ name: RAW });
      posts = [lost];
      const opened = open();
      await enter(ru.entryDraft);
      tap(ru.another);
      return opened;
    },
    'another, typed': async () => {
      server.draft = oldDraft;
      posts = [lost];
      const opened = open();
      await enter(ru.entryDraft);
      typeName(RAW, ru.resultNameLabel);
      tap(ru.another);
      return opened;
    },
    'another, photo': async () => {
      posts = [stored(draftOf({ source: 'photo', name: '' })), lost];
      const opened = open();
      await enter();
      await choosePhoto();
      fireEvent.change(screen.getByLabelText(ru.hintLabel), { target: { value: HINT } });
      await act(async () => tap(ru.create));
      tap(ru.another);
      return opened;
    },
  };

  type Between =
    | 'nothing'
    | 'result and form'
    | 'the window closed'
    | 'the old draft saved'
    | 'the tabs'
    | 'a refused repeat'
    | 'another draft arrives';
  const between: Record<Between, (opened: ReturnType<typeof open>) => Promise<unknown>> = {
    nothing: async () => {},
    'result and form': async () => {
      onForm();
      onDraftScreen();
      onForm();
      onDraftScreen();
    },
    'the window closed': (opened) => closeAndOpen(opened, 'dairy', ru.entryDraft),
    'the old draft saved': async (opened) => {
      onDraftScreen();
      // A draft from a photo has no name yet.
      if (!nameField(ru.resultNameLabel).value) typeName('Соус', ru.resultNameLabel);
      saves = [savedProduct];
      await act(async () => tap(ru.save));
      tap(ru.done);
      await closeAndOpen(opened, 'dairy', ru.entry);
    },
    'the tabs': async () => {
      onForm();
      const photo = button(ru.byPhoto)!.getAttribute('aria-pressed') === 'true';
      tap(photo ? ru.byName : ru.byPhoto);
      tap(photo ? ru.byPhoto : ru.byName);
    },
    'a refused repeat': async () => {
      onForm();
      posts.unshift(refusal(503, 'ai_busy'));
      await act(async () => tap(ru.create));
    },
    'another draft arrives': async (opened) => {
      const { source } = server.draft!;
      server.draft = draftOf({ token: NEWER, name: 'Чужой соус', source });
      await closeAndOpen(opened, 'dairy', ru.entryDraft);
      await later(1);
    },
  };

  const FROM = Object.keys(firstPress) as From[];
  const BETWEEN = Object.keys(between) as Between[];
  const CASES = FROM.flatMap((from) =>
    BETWEEN.flatMap((step) =>
      (['Create', 'Another'] as const)
        // A saved draft has no «Another variant».
        .filter((via) => via === 'Create' || step !== 'the old draft saved')
        .map((via) => [from, step, via] as const)
    )
  );

  it.each(CASES)('first by %s, then %s, again by %s', async (from, step, via) => {
    const opened = (await firstPress[from]()) as ReturnType<typeof open>;
    await loseAndGoOn();
    const first = pressed().at(-1)!.form!;
    // What went out is the one writing already, whatever was typed.
    for (const key of ['name', 'hint']) {
      const words = first.get(key) as string | null;
      if (words !== null) expect(words).toBe(words.replace(/\s+/g, ' ').trim());
    }
    posts = [stored()];
    await between[step](opened);
    const before = pressed().length;

    if (via === 'Create') {
      onForm();
      await act(async () => tap(ru.create));
      expect(await fieldsOf(pressed().at(-1)!.form!)).toBe(await fieldsOf(first));
      return;
    }
    onDraftScreen();
    // «Another variant» draws the draft on the screen, which is the lost press only if it was one.
    const repeats = from.startsWith('another') && step !== 'another draft arrives';
    expect(!!screen.queryByText(ru.anotherCost)).toBe(!repeats);
    await act(async () => tap(ru.another));
    if (from === 'another, photo' && step === 'another draft arrives') {
      // The photo of a draft that came from elsewhere is not here.
      expect(pressed()).toHaveLength(before);
      expect(screen.getByText(ru.errors.need_photo)).toBeVisible();
    } else if (repeats) {
      expect(await fieldsOf(pressed().at(-1)!.form!)).toBe(await fieldsOf(first));
    } else {
      expect(pressed().at(-1)!.form!.get('id')).not.toBe(first.get('id'));
    }
  });
});

describe('saving while another variant is unconfirmed', () => {
  const NEWER = 'b'.repeat(43);
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  const unconfirmed = async (why: 'lost' | 'running' = 'lost', after: Partial<State> = {}) => {
    server.draft = draftOf();
    posts = [why === 'lost' ? lost : stillDrawn];
    outcomes = why === 'lost' ? [lost, lost, lost] : many(stillDrawn, 30);
    const opened = open();
    await enter(ru.entryDraft);
    tap(ru.another);
    // What the server says by the time the patience ends.
    server = { ...server, ...after };
    await later(why === 'lost' ? 12_000 : 150_000);
    expect(screen.getByRole('button', { name: ru.check })).toBeEnabled();
    return opened;
  };
  const enterInName = () => fireEvent.keyDown(nameField(ru.resultNameLabel), { key: 'Enter' });
  const savedText = 'Товар «Манговый соус» сохранён.';
  const savesOld = () => {
    expect(savedCalls()).toHaveLength(1);
    expect(savedCalls()[0].body).toMatchObject({ token: TOKEN });
    expect(pressed()).toHaveLength(1);
  };

  it.each(['lost', 'running'] as const)('saves the old draft by the button (%s)', async (why) => {
    saves = [savedProduct];
    await unconfirmed(why);
    await act(async () => tap(ru.save));
    expect(screen.getByText(savedText)).toBeVisible();
    savesOld();
  });

  it('saves it from the keyboard', async () => {
    saves = [savedProduct];
    await unconfirmed();
    await act(async () => void enterInName());
    savesOld();
  });

  it.each([
    ['the switch is off', { enabled: false, attempts: null }],
    [
      'the share is used up',
      { usedUp: { code: 'personal_share_used_up', message: 'no', until: '2027-01-01T00:00:00Z' } },
    ],
  ])('saves it while %s', async (_, state) => {
    saves = [savedProduct];
    await unconfirmed('lost', state);
    await act(async () => tap(ru.save));
    savesOld();
  });

  it('saves over similar cards, and keeps the draft for an exact one', async () => {
    const cards = [productCard('sauce', 'Соус', 'Sauce', 'words')];
    saves = [
      refusal(409, 'personal_exact_card', { cards }),
      refusal(409, 'PRODUCT_CHOICE_REQUIRED', { cards, canReject: true }),
      savedProduct,
    ];
    await unconfirmed();
    await act(async () => tap(ru.save));
    await act(async () => tap(ru.save));
    await act(async () => tap(ru.saveAnyway));
    expect(savedCalls()[2].body!.confirmation).toBeDefined();
    expect(screen.getByText(savedText)).toBeVisible();
  });

  it('does not save while the outcome is being asked for, nor ask while saving', async () => {
    const question = held();
    const saving = held();
    saves = [saving.step];
    await unconfirmed();
    outcomes = [question.step];
    tap(ru.check);
    await later(1);
    expect(button(ru.save)).toBeDisabled();
    enterInName();
    expect(savedCalls()).toEqual([]);
    await act(async () => question.release(lost));
    await later(12_000);
  });

  it('cannot check while it saves', async () => {
    const saving = held();
    saves = [saving.step];
    await unconfirmed();
    tap(ru.save);
    await later(1);
    expect(button(ru.check)).toBeDisabled();
    enterInName();
    await act(async () => void usePersonalPicture.getState().check());
    await later(20_000);
    expect(asked()).toHaveLength(3);
    await act(async () => saving.release(savedProduct));
    savesOld();
  });

  it('leaves the saved screen and keeps the newer draft that has arrived', async () => {
    saves = [
      () => {
        server.draft = draftOf({
          token: NEWER,
          name: 'Новый соус',
          imageUrl: `/api/personal-emoji/${NEWER}`,
        });
        return json({ product: { id: 'p1', name: 'Манговый соус' }, alreadySaved: false });
      },
    ];
    const window_ = await unconfirmed();
    await act(async () => tap(ru.save));
    await later(20_000);
    expect(screen.getByText(savedText)).toBeVisible();
    tap(ru.done);
    window_.close();
    window_.reopen();
    await enter(ru.entryDraft);
    expect(nameField(ru.resultNameLabel)).toHaveValue('Новый соус');
    outcomes = [
      stored(
        draftOf({ token: NEWER, name: 'Новый соус', imageUrl: `/api/personal-emoji/${NEWER}` })
      ),
    ];
    tap(ru.check);
    await later(1);
    expect(button(ru.check)).toBeNull();
    expect(nameField(ru.resultNameLabel)).toHaveValue('Новый соус');
    expect(pressed()).toHaveLength(1);
  });

  it('shows the newer draft when the server has replaced the old one', async () => {
    saves = [
      () => {
        server.draft = draftOf({
          token: NEWER,
          name: 'Новый соус',
          imageUrl: `/api/personal-emoji/${NEWER}`,
        });
        return refusal(409, 'personal_draft_replaced')();
      },
    ];
    await unconfirmed();
    await act(async () => tap(ru.save));
    expect(await screen.findByText(ru.errors.personal_draft_replaced)).toBeVisible();
    await waitFor(() => expect(nameField(ru.resultNameLabel)).toHaveValue('Новый соус'));
    expect(button(ru.save)).toBeEnabled();
  });
});

describe('saving', () => {
  const openDraft = async (locale: Locale = 'ru') => {
    server.draft = draftOf();
    const opened = open(locale);
    await enter(messages[locale].catalog.personalPicture.entryDraft);
    return opened;
  };

  it('saves, shows the product in the category at once and offers the list', async () => {
    saves = [savedProduct];
    await openDraft();
    await act(async () => tap(ru.save));
    expect(screen.getByText('Товар «Манговый соус» сохранён.')).toBeVisible();
    expect(onSuccess).toHaveBeenCalledWith({ id: 'p1', name: 'Манговый соус' });
    expect(mocks.router.refresh).toHaveBeenCalled();
    expect(savedCalls()[0].body).toEqual({
      token: TOKEN,
      name: 'Манговый соус',
      categoryId: 'dairy',
    });
    await act(async () => tap(ru.addToList));
    await waitFor(() =>
      expect(
        screen.getAllByRole('status').some((one) => one.textContent!.includes('добавлен в список'))
      ).toBe(true)
    );
    expect(requests('/api/lists/list-1/items')[0].body).toMatchObject({
      items: [{ productId: 'p1', variantId: null }],
    });
  });

  it('repeats a save whose answer was lost with the same token and keeps the draft', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    saves = [lost, lost, savedProduct];
    await openDraft();
    // The server has saved: it shows no draft any more.
    server.draft = null;
    tap(ru.save);
    await later(1_000);
    expect(await screen.findByText(ru.errors.save_unconfirmed)).toBeVisible();
    act(() => void usePersonalPicture.getState().load());
    await later(1);
    expect(screen.getByRole('button', { name: ru.save })).toBeEnabled();
    await act(async () => tap(ru.save));
    expect(screen.getByText('Товар «Манговый соус» сохранён.')).toBeVisible();
    expect(savedCalls().map(({ body }) => body!.token)).toEqual([TOKEN, TOKEN, TOKEN]);
  });

  it('keeps the draft to rename it when the card exists already', async () => {
    saves = [
      refusal(409, 'personal_exact_card', { cards: [productCard('milk', 'Молоко', 'Milk')] }),
      savedProduct,
    ];
    await openDraft();
    await act(async () => tap(ru.save));
    expect(alertText()).toContain('Такая карточка уже есть');
    expect(screen.getByRole('button', { name: /^Молоко/ })).toBeVisible();
    expect(button(ru.saveAnyway)).toBeNull();
    fireEvent.change(screen.getByLabelText(ru.resultNameLabel), {
      target: { value: 'Мой соус' },
    });
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => tap(ru.save));
    expect(savedCalls()[1].body).toMatchObject({ name: 'Мой соус', token: TOKEN });
  });

  it('shows the similar cards and saves over them when the person says so', async () => {
    const cards = [productCard('sauce', 'Соус', 'Sauce', 'words')];
    saves = [refusal(409, 'PRODUCT_CHOICE_REQUIRED', { cards, canReject: true }), savedProduct];
    await openDraft();
    await act(async () => tap(ru.save));
    expect(screen.getByRole('button', { name: /^Соус/ })).toBeVisible();
    await act(async () => tap(ru.saveAnyway));
    expect(savedCalls()[1].body!.confirmation).toEqual({
      name: 'Манговый соус',
      rejected: ['sauce'],
    });
  });

  it.each([
    ['personal_draft_expired', messages.ru.api.personalEmoji.draftExpired],
    ['personal_draft_replaced', ru.errors.personal_draft_replaced],
    ['personal_saved_gone', messages.ru.api.personalEmoji.savedGone],
    ['personal_press_invalid', messages.ru.api.personalEmoji.pressInvalid],
    ['personal_save_failed', messages.ru.api.personalEmoji.saveFailed],
  ])('%s has its own text', async (code, text) => {
    saves = [refusal(code === 'personal_save_failed' ? 500 : 409, code)];
    await openDraft();
    server.draft = code === 'personal_save_failed' ? server.draft : null;
    await act(async () => tap(ru.save));
    expect(await screen.findByText(text)).toBeVisible();
  });

  it('can still save a draft while the switch is off, with nothing new to make', async () => {
    server = { enabled: false, draft: draftOf(), attempts: null, usedUp: null };
    saves = [savedProduct];
    open();
    await enter(ru.entryDraft);
    expect(button(ru.another)).toBeNull();
    expect(button(ru.change)).toBeNull();
    expect(screen.queryByText(/осталось/)).toBeNull();
    await act(async () => tap(ru.save));
    expect(screen.getByText('Товар «Манговый соус» сохранён.')).toBeVisible();
  });
});

// Every code of FR-18, in three languages: its own text, the typed input kept, and the same error in
// the new language after a switch.
const LOCALES: Locale[] = ['ru', 'en', 'es'];
type Case = [string, number, string, object?];
const CASES: Case[] = [
  ['ai_busy', 503, 'api.aiQuota.busy'],
  ['ai_month_used_up', 503, 'api.aiQuota.monthlyUsedUp'],
  ['personal_share_used_up', 503, 'api.aiQuota.shareUsedUp'],
  ['personal_attempts_used_up', 503, 'api.aiQuota.attemptsUsedUp'],
  ['ai_day_used_up', 429, 'api.aiQuota.exhausted'],
  ['ai_off', 403, 'api.aiQuota.disabled'],
  ['ai_unavailable', 503, 'api.aiQuota.unavailable'],
  ['personal_google_unavailable', 503, 'api.personalEmoji.googleUnavailable', { counted: true }],
  ['personal_refused_by_rules', 422, 'api.personalEmoji.refusedByRules', { counted: true }],
  ['personal_no_picture', 502, 'api.personalEmoji.noPicture', { counted: true }],
  ['PHOTO_TYPE', 415, 'account.avatar.photoIssue.PHOTO_TYPE'],
  ['PHOTO_ANIMATED', 415, 'account.avatar.photoIssue.PHOTO_ANIMATED'],
  ['PHOTO_UNREADABLE', 422, 'account.avatar.photoIssue.PHOTO_UNREADABLE'],
  ['PHOTO_DIMENSIONS', 422, 'account.avatar.photoIssue.PHOTO_DIMENSIONS'],
  ['PHOTO_TOO_LARGE', 413, 'account.avatar.photoIssue.PHOTO_TOO_LARGE'],
  ['personal_exact_card', 409, 'api.personalEmoji.exactCard', { cards: [] }],
  ['personal_press_invalid', 409, 'api.personalEmoji.pressInvalid'],
  ['personal_pictures_off', 404, 'api.personalEmoji.off'],
  ['PRODUCT_SEARCH_FAILED', 503, 'api.products.searchFailed'],
  ['personal_category_invalid', 400, 'api.products.invalidCategoryId'],
  ['personal_name_invalid', 400, 'api.personalEmoji.invalidName'],
  ['personal_request_invalid', 400, 'api.personalEmoji.invalidRequest'],
];

/** The words of a message without its parameters, so that a date does not matter. */
const textOf = (locale: Locale, key: string) =>
  key
    .split('.')
    .reduce<unknown>((part, name) => (part as Record<string, unknown>)[name], messages[locale])!
    .toString()
    .split('{')[0]
    .trim();

describe.each(LOCALES)('errors in %s', (locale) => {
  const words = messages[locale].catalog.personalPicture;
  const next = LOCALES[(LOCALES.indexOf(locale) + 1) % LOCALES.length];
  const inLocale = (language: Locale, client: QueryClient) => (
    <NextIntlClientProvider locale={language} messages={messages[language]} timeZone="UTC">
      {view(true, client)}
    </NextIntlClientProvider>
  );

  it.each(CASES)('%s', async (code, status, key, more = {}) => {
    posts = [refusal(status, code, more)];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rendered = render(inLocale(locale, client));
    await enter(words.entry);
    typeName('Манговый соус', words.nameLabel);
    await act(async () => tap(words.create));
    await waitFor(() => expect(document.body.textContent).toContain(textOf(locale, key)));
    const counted = messages[locale].api.personalEmoji.counted;
    expect(document.body.textContent!.includes(counted)).toBe('counted' in more);
    expect(nameField(words.nameLabel)).toHaveValue('Манговый соус');

    rendered.rerender(inLocale(next, client));
    expect(document.body.textContent).toContain(textOf(next, key));
    expect(document.body.textContent).not.toContain('server text');
    expect(nameField(messages[next].catalog.personalPicture.nameLabel)).toHaveValue(
      'Манговый соус'
    );
  });

  it('keeps a chosen photo and its hint through a refusal', async () => {
    posts = [refusal(503, 'ai_busy')];
    render(inLocale(locale, new QueryClient()));
    await enter(words.entry);
    fireEvent.click(screen.getByRole('button', { name: words.byPhoto }));
    await act(async () => {
      fireEvent.change(screen.getByTestId('personal-photo-file'), {
        target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] },
      });
    });
    fireEvent.change(screen.getByLabelText(words.hintLabel), { target: { value: 'крышка' } });
    await act(async () => tap(words.create));
    expect(screen.getByRole('img', { name: words.photoAlt })).toBeVisible();
    expect(screen.getByLabelText(words.hintLabel)).toHaveValue('крышка');
    expect(screen.getByRole('button', { name: words.create })).toBeEnabled();
  });

  it('keeps a draft savable when the share is used up', async () => {
    const until = '2027-01-01T00:00:00.000Z';
    server = {
      enabled: true,
      draft: draftOf(),
      attempts: { limit: 10, left: 3 },
      usedUp: { code: 'personal_share_used_up', message: 'server text', until },
    };
    saves = [savedProduct];
    render(inLocale(locale, new QueryClient()));
    await enter(words.entryDraft);
    const date = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'long',
      timeZone: 'UTC',
    }).format(new Date(until));
    expect(document.body.textContent).toContain(
      messages[locale].api.aiQuota.shareUsedUp.replace('{date}', date)
    );
    expect(screen.getByRole('button', { name: words.another })).toBeDisabled();
    await act(async () => tap(words.save));
    expect(savedCalls()).toHaveLength(1);
  });

  it('says the reason of an attempt that failed and was counted', async () => {
    posts = [() => json({ outcome: 'failed', counted: true, message: 'server text' })];
    render(inLocale(locale, new QueryClient()));
    await enter(words.entry);
    typeName('Соус', words.nameLabel);
    await act(async () => tap(words.create));
    const api = messages[locale].api.personalEmoji;
    expect(alertText()).toBe(`${api.failed} ${api.counted}`);
  });
});

describe('after a screen of an own product (AGE-2090)', () => {
  it('has none of its words when the wait ended after the screen was left', async () => {
    let answer = () => {};
    posts = [
      () =>
        new Promise<Response>(
          (resolve) =>
            (answer = () => resolve(refusal(503, 'personal_google_unavailable')() as Response))
        ),
    ];
    let wait: Promise<void>;
    act(() => {
      const state = usePersonalPicture.getState();
      state.openFor('own-1', 'Чайный гриб');
      wait = usePersonalPicture.getState().startPress('dairy', 'own-1');
      usePersonalPicture.getState().closeFor();
    });
    await act(async () => {
      answer();
      await wait;
    });
    expect(usePersonalPicture.getState().form.name).toBe('');
    open();
    fireEvent.change(document.querySelector('#productName')!, {
      target: { value: 'Кефир домашний' },
    });
    await enter();
    expect(nameField().value).toBe('Кефир домашний');
  });
});

// Poco on PR 305: nothing of an answer about pictures reaches the window unchecked.
describe('an answer about pictures that cannot be (AGE-2090)', () => {
  it.each([
    ['more left than the limit', { limit: 3, left: 4 }],
    ['a negative rest', { limit: 3, left: -1 }],
    ['a part of a limit', { limit: 3.5, left: 1 }],
  ])('writes no number of attempts in the window of a new item: %s', async (_, attempts) => {
    server.attempts = attempts;
    open();
    await enter();
    typeName('Манговый соус');
    expect(button(ru.create)).toBeEnabled();
    expect(screen.queryByText(/осталось:/)).toBeNull();
  });

  it.each([
    ['the address of another draft', { imageUrl: `/api/personal-emoji/${'b'.repeat(43)}` }],
    ['an expiry that is no date', { expiresAt: 'soon' }],
  ])('offers no draft at the way into the pictures: %s', async (_, over) => {
    server.draft = draftOf(over);
    open();
    await waitFor(() => expect(requests('/api/personal-emoji')).toHaveLength(1));
    await act(async () => undefined);
    expect(button(ru.entryDraft)).toBeNull();
    expect(button(ru.entry)).toBeNull();
  });
});
