import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import type { OwnProduct } from '@/lib/own-product';
import { readDraft, revokeDrafts } from '@/lib/own-product-draft';
import { WithQueryClient } from '@/test/with-query-client';

// AC-16 of AGE-2090: every state of «My products», one case for each row of FR-12, and what the
// screen does with each answer. The server is a fake of the three routes.

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => nav }));
const session = vi.hoisted(() => ({
  current: { status: 'authenticated', data: { user: { id: 'u1' } } as object | null },
}));
vi.mock('next-auth/react', () => ({
  useSession: () => session.current,
  signOut: vi.fn(async () => undefined),
  signIn: vi.fn(),
  getProviders: vi.fn(async () => ({})),
}));

import AccountPage from './page';

const texts = messages.en.account.products;
const VERSION = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';

const product = (id: string, name: string, values: Partial<OwnProduct> = {}): OwnProduct => ({
  id,
  name,
  nameEn: name,
  nameEs: null,
  categoryId: 'fruit',
  category: { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta' },
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: false,
  hasPicture: false,
  updatedAt: VERSION,
  ...values,
});
const CATEGORIES = [
  { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta' },
  { id: 'home', name: 'Дом', nameEn: 'Home', nameEs: 'Hogar' },
];

type Answer = () => Response | Promise<Response>;
let stored: OwnProduct[];
let accountId: string;
let guest: boolean;
/** The answer of each write in turn, and of the reads of the list when a case sets one. */
let writes: Answer[];
let reads: Answer | null;
let sent: { method: string; url: string; body: any }[];

const listAnswer = () => Response.json({ accountId, products: stored });
const json = (body: unknown, status: number, headers?: Record<string, string>) => () =>
  Response.json(body, { status, headers });
const lost: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
const listReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === LIST_URL).length;
const LIST_URL = '/api/account/products';

beforeEach(() => {
  sessionStorage.clear();
  nav.push.mockReset();
  stored = [product('p1', 'Kombucha'), product('p2', 'Peanut', { hasPicture: true })];
  accountId = 'u1';
  guest = false;
  writes = [];
  reads = null;
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
        const answer = writes.shift();
        if (!answer) throw new Error('A write that the case did not expect');
        return answer();
      }
      if (url === LIST_URL) return (reads ?? listAnswer)();
      if (url === '/api/categories') return Response.json(CATEGORIES);
      return Response.json({
        user: {
          id: accountId,
          email: 'user@example.com',
          name: 'Alice',
          role: 'USER',
          createdAt: '2026-11-20T10:00:00.000Z',
          hasPassword: true,
          hasGoogle: false,
          isGuest: guest,
          isOnlyAdmin: false,
        },
      });
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function open(locale: Locale = 'en') {
  return render(
    <WithQueryClient>
      <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
        <AccountPage />
      </NextIntlClientProvider>
    </WithQueryClient>
  );
}
const rowButton = () => screen.findByRole('button', { name: new RegExp(`^${texts.title}`) });
async function openList() {
  const view = open();
  fireEvent.click(await rowButton());
  return { view, dialog: await screen.findByRole('dialog') };
}
const button = (name: string) => screen.getByRole('button', { name });
const findButton = (name: string) => screen.findByRole('button', { name });
async function openProduct(name = 'Kombucha') {
  const opened = await openList();
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
  return opened;
}
const nameField = () => screen.getByLabelText(texts.nameLabel) as HTMLInputElement;
const rename = (value: string) => fireEvent.change(nameField(), { target: { value } });
const press = (name: string) => fireEvent.click(button(name));
const alerts = () => screen.queryAllByRole('alert').map((one) => one.textContent);
const saved = (values: Partial<OwnProduct>) => () => {
  stored = stored.map((one) => (one.id === 'p1' ? { ...one, ...values, updatedAt: LATER } : one));
  return Response.json({ accountId, product: stored[0] });
};

describe('the row of the account page', () => {
  it('has the number of products once it is known, and no number while it is not', async () => {
    let release = () => {};
    reads = () => new Promise<Response>((resolve) => (release = () => resolve(listAnswer())));
    open();
    expect((await rowButton()).textContent).toBe(texts.title);
    // The row can be on the screen before its read is sent: there is nothing to release yet.
    await waitFor(() => expect(listReads()).toBe(1));
    release();
    await waitFor(async () => expect((await rowButton()).textContent).toContain('2 products'));
  });

  it('keeps the row without a number when the read fails', async () => {
    reads = json({ error: 'no' }, 500);
    open();
    expect((await rowButton()).textContent).toBe(texts.title);
    await waitFor(() => expect(listReads()).toBe(1));
    expect((await rowButton()).textContent).toBe(texts.title);
  });

  it('is not shown to a guest, and nothing is read for one', async () => {
    guest = true;
    open();
    await screen.findByRole('button', { name: messages.en.account.menu.share });
    expect(screen.queryByRole('button', { name: new RegExp(`^${texts.title}`) })).toBeNull();
    expect(listReads()).toBe(0);
  });
});

describe('the list', () => {
  it('shows a placeholder while it loads', async () => {
    reads = () => new Promise<Response>(() => {});
    await openList();
    expect(screen.getByRole('status', { name: texts.loading })).toBeTruthy();
  });

  it('tells a failure and reads again on a press', async () => {
    reads = json({ error: 'no' }, 500);
    await openList();
    const retry = await findButton(messages.en.common.loadState.retry);
    reads = null;
    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: /^Kombucha/ })).toBeTruthy();
  });

  it('says how products appear when there are none', async () => {
    stored = [];
    await openList();
    expect(await screen.findByText(texts.empty)).toBeTruthy();
    expect(screen.getByText(texts.emptyHint)).toBeTruthy();
  });

  it('shows name and category, searches by name and clears a search without a result', async () => {
    await openList();
    expect((await screen.findByRole('button', { name: /^Kombucha/ })).textContent).toBe(
      'KombuchaFruit'
    );
    const search = screen.getByRole('searchbox', { name: texts.searchLabel });
    fireEvent.change(search, { target: { value: 'pea' } });
    expect(screen.queryByRole('button', { name: /^Kombucha/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText(texts.noResults)).toBeTruthy();
    press(texts.clear);
    expect(screen.getByRole('button', { name: /^Kombucha/ })).toBeTruthy();
  });
});

describe('a change', () => {
  it('cannot be saved without a change, and tells that the name is one in all languages', async () => {
    await openProduct();
    expect(screen.getByText(texts.nameHint)).toBeTruthy();
    expect((button(texts.save) as HTMLButtonElement).disabled).toBe(true);
    rename('  Kombucha ');
    expect((button(texts.save) as HTMLButtonElement).disabled).toBe(true);
    rename('');
    expect((button(texts.save) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends the changed fields once, with the version that was shown', async () => {
    let release = () => {};
    writes = [
      () =>
        new Promise<Response>(
          (resolve) => (release = () => resolve(saved({ name: 'Tea', nameEn: 'Tea' })()))
        ),
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    fireEvent.click(button(texts.saving));
    fireEvent.submit(nameField().closest('form')!);
    expect(sent).toEqual([
      { method: 'PATCH', url: `${LIST_URL}/p1`, body: { name: 'Tea', updatedAt: VERSION } },
    ]);
    release();
    expect(await screen.findByText(texts.saved)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Tea/ })).toBeTruthy();
    expect(readDraft()).toBeNull();
  });

  const card = {
    id: 'apple',
    name: 'Яблоко',
    nameEn: 'Apple',
    nameEs: null,
    categoryId: 'fruit',
    category: { ...CATEGORIES[0], emoji: '🍎', isCustom: false, imageUrl: null },
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    isCustom: false,
    variants: [],
    match: 'exact',
    matchedVariant: null,
  };

  it.each([
    [false, texts.taken],
    [true, texts.similar],
  ])('shows the card of a name that is taken or similar (may reject: %s)', async (can, text) => {
    writes = [
      json(
        {
          code: 'PRODUCT_CHOICE_REQUIRED',
          error: 'x',
          accountId: 'u1',
          productId: 'p1',
          // The screen reads the kind of the card; `canReject` of the server says the same.
          cards: [{ ...card, match: can ? 'words' : 'exact' }],
          canReject: can,
        },
        409
      ),
      saved({ name: 'Apples', nameEn: 'Apples' }),
    ];
    await openProduct();
    rename('Apples');
    press(texts.save);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(within(screen.getByRole('list', { name: texts.cards })).getByText('Apple')).toBeTruthy();
    if (!can) {
      expect(screen.queryByRole('button', { name: texts.keepMine })).toBeNull();
      return;
    }
    press(texts.keepMine);
    await screen.findByText(texts.saved);
    expect(sent[1].body.confirmation).toEqual({ name: 'Apples', rejected: ['apple'] });
  });

  it('shows the values of another tab beside the typed one; the next press names the new version', async () => {
    const now = product('p1', 'Sauerkraut', {
      categoryId: 'home',
      category: CATEGORIES[1],
      updatedAt: LATER,
    });
    writes = [
      json({ code: 'PRODUCT_CHANGED', error: 'x', accountId: 'u1', product: now }, 409),
      saved({ name: 'Tea', nameEn: 'Tea' }),
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.conflict)).toBeTruthy();
    expect(screen.getByText('Now: Sauerkraut')).toBeTruthy();
    expect(screen.getByText('Now: Home')).toBeTruthy();
    expect(nameField().value).toBe('Tea');
    // The category was not typed in, so it takes the present one.
    expect((screen.getByLabelText(texts.categoryLabel) as HTMLSelectElement).value).toBe('home');
    expect(sent).toHaveLength(1);
    press(texts.save);
    await screen.findByText(texts.saved);
    expect(sent[1].body).toEqual({ name: 'Tea', updatedAt: LATER });
  });

  it('says that the product is gone, only after the list has told so', async () => {
    writes = [
      () => {
        stored = stored.slice(1);
        return Response.json({ error: 'x' }, { status: 404 });
      },
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.gone)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Kombucha/ })).toBeNull();
    expect(readDraft()).toBeNull();
  });

  it.each([
    ['the network is lost', lost],
    ['the answer cannot be read', () => new Response('<html>', { status: 200 })],
    ['the answer is a 500 without a code', json({ error: 'x' }, 500)],
  ] as [string, Answer][])('reads the list when %s: not saved', async (_title, answer) => {
    writes = [answer];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.notSaved)).toBeTruthy();
    expect(nameField().value).toBe('Tea');
    expect(sent).toHaveLength(1);
  });

  it('keeps «we do not know» while the list cannot be read, and tells success when it can', async () => {
    writes = [
      () => {
        saved({ name: 'Tea', nameEn: 'Tea' })();
        reads = lost;
        return lost();
      },
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    expect(nameField().value).toBe('Tea');
    press(texts.checkAgain);
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    reads = null;
    fireEvent.click(await findButton(texts.checkAgain));
    expect(await screen.findByText(texts.saved)).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  it('erases the draft and shows the list of another account', async () => {
    writes = [
      () => {
        accountId = 'u2';
        stored = [product('q1', 'Their product')];
        return lost();
      },
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByRole('button', { name: /^Their product/ })).toBeTruthy();
    expect(readDraft()).toBeNull();
    expect(screen.queryByText(texts.saved)).toBeNull();
  });

  it('offers to sign in after an expired sign-in, and keeps the typed text', async () => {
    writes = [json({ error: 'x' }, 401)];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.signedOut)).toBeTruthy();
    expect(button(texts.signIn)).toBeTruthy();
    expect(readDraft()).toMatchObject({ accountId: 'u1', productId: 'p1', name: 'Tea' });
  });

  it('tells when to try again after the limit, and keeps the typed text', async () => {
    writes = [json({ error: 'Too many requests.' }, 429, { 'Retry-After': '1801' })];
    await openProduct();
    rename('Tea');
    press(texts.save);
    await waitFor(() => expect(alerts()).toContain('Too many requests. Try again in 31 min.'));
    expect(nameField().value).toBe('Tea');
  });

  it('offers «again» when the server is busy, and sends only on the press', async () => {
    writes = [
      json({ code: 'PRODUCT_BUSY', error: 'Busy now.' }, 503),
      saved({ name: 'Tea', nameEn: 'Tea' }),
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    const again = await findButton(texts.again);
    expect(alerts()).toContain('Busy now.');
    expect(sent).toHaveLength(1);
    fireEvent.click(again);
    await screen.findByText(texts.saved);
    expect(sent).toHaveLength(2);
  });
});

describe('the picture and the deletion', () => {
  it('asks before the picture goes, and tells that it is gone', async () => {
    writes = [
      () => {
        stored = [{ ...stored[0] }, { ...stored[1], hasPicture: false, updatedAt: LATER }];
        return Response.json({ accountId, product: stored[1] });
      },
    ];
    await openProduct('Peanut');
    press(texts.removePicture);
    expect(screen.getByText(texts.pictureText)).toBeTruthy();
    expect(sent).toEqual([]);
    press(texts.removePicture);
    expect(await screen.findByText(texts.pictureRemoved)).toBeTruthy();
    expect(sent[0].body).toEqual({ removeImage: true, updatedAt: VERSION });
    expect(screen.queryByRole('button', { name: texts.removePicture })).toBeNull();
  });

  it('asks before the deletion, tells that it is done and moves to the neighbour row', async () => {
    writes = [
      () => {
        stored = stored.slice(1);
        return Response.json({ success: true, accountId, productId: 'p1' });
      },
    ];
    await openProduct();
    press(texts.delete);
    expect(screen.getByText(texts.deleteText)).toBeTruthy();
    expect(sent).toEqual([]);
    press(texts.delete);
    expect(await screen.findByText(texts.deleted)).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe('PeanutFruit'));
  });

  it('says «we do not know whether it was deleted», then that it was not', async () => {
    writes = [
      () => {
        reads = lost;
        return lost();
      },
    ];
    await openProduct();
    press(texts.delete);
    press(texts.delete);
    expect(await screen.findByText(texts.unknownDelete)).toBeTruthy();
    reads = null;
    press(texts.checkAgain);
    expect(await screen.findByText(texts.notDeleted)).toBeTruthy();
    expect(sent).toHaveLength(1);
  });
});

describe('leaving the form', () => {
  it.each([
    ['Cancel', () => press(messages.en.common.cancel)],
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['the cross', () => press(messages.en.common.close)],
  ])('%s returns to the list, erases the draft and focuses the row', async (_title, leave) => {
    await openProduct();
    rename('Tea');
    expect(readDraft()).not.toBeNull();
    leave();
    expect(readDraft()).toBeNull();
    await waitFor(() => expect(document.activeElement?.textContent).toBe('KombuchaFruit'));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('opens a draft of this account again, and not one of another', async () => {
    const draft = {
      accountId: 'u1',
      productId: 'p1',
      instance: 'before',
      name: 'Tea',
      categoryId: 'fruit',
      base: { name: 'Kombucha', categoryId: 'fruit', updatedAt: VERSION },
    };
    sessionStorage.setItem('clickmoji:own-product-draft', JSON.stringify(draft));
    const first = open();
    expect(await screen.findByDisplayValue('Tea')).toBeTruthy();
    first.unmount();

    sessionStorage.setItem(
      'clickmoji:own-product-draft',
      JSON.stringify({ ...draft, accountId: 'u9' })
    );
    open();
    await rowButton();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// B3: an answer that does not prove what became of this very write is followed by a read of the list.
const patched = (values: Partial<OwnProduct> = {}) =>
  product('p1', 'Tea', { updatedAt: LATER, ...values });
const changed = (values: Record<string, unknown> = {}) =>
  json(
    {
      code: 'PRODUCT_CHANGED',
      error: 'x',
      accountId: 'u1',
      product: product('p1', 'Sauerkraut', { updatedAt: LATER }),
      ...values,
    },
    409
  );
const similar = {
  id: 'apple',
  name: 'Яблоко',
  nameEn: 'Apple',
  nameEs: null,
  categoryId: 'fruit',
  category: { ...CATEGORIES[0], emoji: '🍎', isCustom: false, imageUrl: null },
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: false,
  variants: [],
  match: 'exact',
  matchedVariant: null,
};
const choice = (values: Record<string, unknown> = {}) =>
  json(
    {
      code: 'PRODUCT_CHOICE_REQUIRED',
      error: 'x',
      accountId: 'u1',
      productId: 'p1',
      cards: [similar],
      canReject: true,
      ...values,
    },
    409
  );

describe('an answer that proves nothing', () => {
  const done = (body: Record<string, unknown>) =>
    json({ accountId: 'u1', product: patched(), ...body }, 200);

  it.each([
    ['200 with another product', done({ product: patched({ id: 'p2' }) })],
    ['200 of another account', done({ accountId: 'u2' })],
    ['200 that names no account', done({ accountId: undefined })],
    ['200 where the sent name did not change', done({ product: patched({ name: 'Kombucha' }) })],
    ['200 with a version that is not a time', done({ product: patched({ updatedAt: 'soon' }) })],
    [
      '200 with a version before the sent one',
      done({ product: patched({ updatedAt: '2026-11-01T00:00:00.000Z' }) }),
    ],
    ['409 changed with another product', changed({ product: patched({ id: 'p2' }) })],
    ['409 changed with a bad version', changed({ product: patched({ updatedAt: 'soon' }) })],
    [
      '409 changed with the sent version',
      changed({ product: product('p1', 'Sauerkraut', { updatedAt: VERSION }) }),
    ],
    ['409 changed with every sent value in place', changed({ product: patched() })],
    ['409 choice with a card without a name', choice({ cards: [{ id: 'apple' }] })],
    ['409 choice without cards', choice({ cards: [] })],
    ['409 choice for another product', choice({ productId: 'p2' })],
    ['409 choice of another account', choice({ accountId: 'u2' })],
  ])('PATCH %s: the list is read', async (_title, answer) => {
    writes = [answer];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.notSaved)).toBeTruthy();
    expect(nameField().value).toBe('Tea');
    expect(screen.queryByText(texts.saved)).toBeNull();
    expect(screen.queryByText(texts.conflict)).toBeNull();
    expect(screen.queryByRole('list', { name: texts.cards })).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('PATCH 409 choice for a change that sent no name: the list is read', async () => {
    writes = [choice()];
    await openProduct();
    fireEvent.change(screen.getByLabelText(texts.categoryLabel), { target: { value: 'home' } });
    press(texts.save);
    expect(await screen.findByText(texts.notSaved)).toBeTruthy();
    expect(screen.queryByRole('list', { name: texts.cards })).toBeNull();
  });

  it('a lawful repeat without a change is a success', async () => {
    writes = [done({ product: patched({ updatedAt: VERSION }) })];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.saved)).toBeTruthy();
  });

  it.each([
    ['another product', { success: true, accountId: 'u1', productId: 'p2' }],
    ['another account', { success: true, accountId: 'u2', productId: 'p1' }],
    ['no confirmation', { accountId: 'u1', productId: 'p1' }],
  ])('DELETE 200 with %s: the list is read', async (_title, body) => {
    writes = [json(body, 200)];
    await openProduct();
    press(texts.delete);
    press(texts.delete);
    expect(await screen.findByText(texts.notDeleted)).toBeTruthy();
    expect(screen.queryByText(texts.deleted)).toBeNull();
  });

  const badLists: [string, () => unknown][] = [
    [
      'a version that is not a time',
      () => ({ accountId, products: [patched({ updatedAt: 'x' })] }),
    ],
    [
      'two rows of one product',
      () => ({ accountId, products: [patched(), product('p1', 'Kombucha')] }),
    ],
    ['no account', () => ({ products: stored })],
  ];

  it.each(badLists)('a read with %s leaves the outcome unknown', async (_title, body) => {
    writes = [
      () => {
        reads = () => Response.json(body());
        return lost();
      },
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    expect(screen.queryByText(texts.saved)).toBeNull();
    expect(screen.queryByText(texts.notSaved)).toBeNull();
    expect(nameField().value).toBe('Tea');
  });

  it.each(badLists)('the list with %s fails to load, and is not empty', async (_title, body) => {
    reads = () => Response.json(body());
    await openList();
    expect(await findButton(messages.en.common.loadState.retry)).toBeTruthy();
    expect(screen.queryByText(texts.empty)).toBeNull();
    expect(screen.queryByRole('list', { name: texts.title })).toBeNull();
  });

  it('a read with another version shows both values side by side', async () => {
    writes = [
      () => {
        stored = [product('p1', 'Sauerkraut', { updatedAt: LATER }), stored[1]];
        return lost();
      },
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.conflict)).toBeTruthy();
    expect(screen.getByText('Now: Sauerkraut')).toBeTruthy();
    expect(nameField().value).toBe('Tea');
  });
});

// B2: an answer may change only the form that sent the request.
function held() {
  let release: (answer: Answer) => void = () => {};
  const promise = new Promise<Response>((resolve, reject) => {
    release = (answer) => void Promise.resolve(answer()).then(resolve, reject);
  });
  return {
    // A body is read once, and both the list and the check may be waiting for it.
    answer: () => promise.then((response) => response.clone()),
    release: (answer: Answer) =>
      act(async () => {
        release(answer);
        await new Promise((done) => setTimeout(done, 20));
      }),
  };
}

describe('a late answer', () => {
  const lateAnswers: [string, 'PATCH' | 'DELETE', Answer][] = [
    ['success', 'PATCH', json({ accountId: 'u1', product: patched() }, 200)],
    ['conflict', 'PATCH', changed()],
    ['refusal', 'PATCH', json({ error: 'Too many requests.' }, 429, { 'Retry-After': '60' })],
    ['expired sign-in', 'PATCH', json({ error: 'x' }, 401)],
    ['unreadable answer', 'PATCH', lost],
    ['deletion', 'DELETE', json({ success: true, accountId: 'u1', productId: 'p1' }, 200)],
  ];

  /** The first page sends and is replaced before the answer comes. */
  async function sendAndLeave(method: 'PATCH' | 'DELETE') {
    const late = held();
    writes = [late.answer];
    const { view } = await openProduct();
    if (method === 'PATCH') {
      rename('Tea');
      press(texts.save);
    } else {
      press(texts.delete);
      press(texts.delete);
    }
    await waitFor(() => expect(sent).toHaveLength(1));
    return { late, view };
  }

  /** The draft, or the lack of one, the fields and the messages stay as they were. */
  async function stays(release: () => Promise<void>) {
    await screen.findByRole('option', { name: 'Home' });
    const before = {
      draft: readDraft(),
      name: nameField().value,
      text: screen.getByRole('dialog').textContent,
    };
    await release();
    expect(readDraft()).toEqual(before.draft);
    expect(nameField().value).toBe(before.name);
    expect(screen.getByRole('dialog').textContent).toBe(before.text);
  }

  it.each(lateAnswers)(
    '%s after the same product is opened anew',
    async (_title, method, answer) => {
      const { late, view } = await sendAndLeave(method);
      view.unmount();
      open();
      // The page opens a kept draft by itself; a deletion keeps none.
      if (method === 'PATCH') await screen.findByDisplayValue('Tea');
      else await openProduct();
      rename('New name');
      await stays(() => late.release(answer));
      expect(readDraft()).toMatchObject({ productId: 'p1', name: 'New name' });
    }
  );

  it.each(lateAnswers)('%s after another product is opened', async (_title, method, answer) => {
    const { late, view } = await sendAndLeave(method);
    view.unmount();
    open();
    if (method === 'PATCH') {
      await screen.findByDisplayValue('Tea');
      press(messages.en.common.cancel);
      fireEvent.click(await screen.findByRole('button', { name: /^Peanut/ }));
    } else await openProduct('Peanut');
    rename('New name');
    await stays(() => late.release(answer));
    expect(readDraft()).toMatchObject({ productId: 'p2', name: 'New name' });
  });

  it.each(lateAnswers)(
    '%s of one account leaves the draft of another',
    async (_title, method, answer) => {
      const { late, view } = await sendAndLeave(method);
      view.unmount();
      accountId = 'u2';
      stored = [product('q1', 'Their product')];
      await openProduct('Their product');
      rename('New name');
      await stays(() => late.release(answer));
      expect(readDraft()).toMatchObject({ accountId: 'u2', productId: 'q1', name: 'New name' });
    }
  );

  it.each(lateAnswers)(
    '%s after an explicit sign-out neither writes nor erases a draft',
    async (_title, method, answer) => {
      const { late, view } = await sendAndLeave(method);
      act(() => revokeDrafts());
      // The former page is still here: it must not bring the draft back.
      await late.release(answer);
      expect(readDraft()).toBeNull();
      expect(screen.queryByText(texts.saved)).toBeNull();
      view.unmount();
    }
  );

  it.each(lateAnswers)(
    '%s after a sign-out and a sign-in of the same account',
    async (_title, method, answer) => {
      const { late, view } = await sendAndLeave(method);
      act(() => revokeDrafts());
      view.unmount();
      await openProduct();
      rename('New name');
      await stays(() => late.release(answer));
      expect(readDraft()).toMatchObject({ name: 'New name' });
    }
  );

  it.each([
    ['of the same account', 'u1'],
    ['of another account', 'u2'],
  ])('read of the list %s changes nothing in a new form', async (_title, readAccount) => {
    const late = held();
    writes = [
      () => {
        reads = late.answer;
        return lost();
      },
    ];
    const { view } = await openProduct();
    rename('Tea');
    press(texts.save);
    await screen.findByText(texts.checking);
    view.unmount();
    reads = null;
    open();
    await screen.findByDisplayValue('Tea');
    rename('New name');
    await stays(() => late.release(json({ accountId: readAccount, products: [] }, 200)));
    expect(readDraft()).toMatchObject({ accountId: 'u1', name: 'New name' });
  });

  it.each([
    ['answer of the write', false],
    ['read of the list', true],
  ])('%s after the list showed another account keeps that list', async (_title, onRead) => {
    const late = held();
    writes = [
      onRead
        ? () => {
            reads = late.answer;
            return lost();
          }
        : late.answer,
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    await waitFor(() => expect(sent).toHaveLength(1));
    if (onRead) await screen.findByText(texts.checking);
    // Another tab has signed another account in, and the list is read on return to this one.
    reads = json({ accountId: 'u2', products: [product('q1', 'Their product')] }, 200);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await screen.findByRole('button', { name: /^Their product/ });
    await late.release(
      onRead
        ? json({ accountId: 'u1', products: stored }, 200)
        : json({ accountId: 'u1', product: patched() }, 200)
    );
    focusManager.setFocused(undefined);
    expect(screen.getByRole('button', { name: /^Their product/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Kombucha/ })).toBeNull();
    expect(screen.queryByText(texts.saved)).toBeNull();
    expect(readDraft()).toBeNull();
  });

  it('keeps the draft of the same form after an expired sign-in, and writes on', async () => {
    writes = [json({ error: 'x' }, 401)];
    await openProduct();
    rename('Tea');
    press(texts.save);
    await screen.findByText(texts.signedOut);
    rename('Teapot');
    expect(readDraft()).toMatchObject({ accountId: 'u1', productId: 'p1', name: 'Teapot' });
  });

  it('a draft of another account does not keep this one from being written', async () => {
    sessionStorage.setItem(
      'clickmoji:own-product-draft',
      JSON.stringify({
        accountId: 'u9',
        productId: 'p9',
        instance: 'theirs',
        name: 'Secret',
        categoryId: 'fruit',
        base: { name: 'x', categoryId: 'fruit', updatedAt: VERSION },
      })
    );
    await openProduct();
    rename('Tea');
    expect(readDraft()).toMatchObject({ accountId: 'u1', name: 'Tea' });
  });
});

// B3: an answer that the schema refuses reaches neither the screen, the draft nor the list.
describe('a read that cannot be believed', () => {
  const former = () =>
    Response.json({
      accountId: 'u1',
      products: [product('p1', 'Sauerkraut', { updatedAt: '2026-11-01T10:00:00.000Z' })],
    });

  it('of a former version leaves the outcome unknown, the version, the form and the list', async () => {
    writes = [
      () => {
        reads = former;
        return lost();
      },
      lost,
    ];
    await openProduct();
    rename('Tea');
    press(texts.save);
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    expect(screen.queryByText(texts.conflict)).toBeNull();
    expect(nameField().value).toBe('Tea');
    expect(readDraft()).toMatchObject({ base: { updatedAt: VERSION } });
    press(texts.save);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body.updatedAt).toBe(VERSION);
    await screen.findByText(texts.unknownSave);
    press(messages.en.common.cancel);
    expect(await screen.findByRole('button', { name: /^Kombucha/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Sauerkraut/ })).toBeNull();
  });

  it('of a former version leaves a deletion unknown', async () => {
    writes = [
      () => {
        reads = () =>
          Response.json({
            accountId: 'u1',
            products: [product('p1', 'Kombucha', { updatedAt: '2026-11-01T10:00:00.000Z' })],
          });
        return lost();
      },
    ];
    await openProduct();
    press(texts.delete);
    press(texts.delete);
    expect(await screen.findByText(texts.unknownDelete)).toBeTruthy();
    expect(screen.queryByText(texts.notDeleted)).toBeNull();
  });

  it('with a category name that cannot be shown does not break the screen', async () => {
    reads = () =>
      Response.json({
        accountId: 'u1',
        products: [{ ...stored[0], category: { ...stored[0].category, nameEs: 7 } }],
      });
    await openList();
    expect(await findButton(messages.en.common.loadState.retry)).toBeTruthy();
    expect((await rowButton()).textContent).toBe(texts.title);
  });

  it('keeps the list that was read before, when a later read cannot be believed', async () => {
    await openList();
    await screen.findByRole('button', { name: /^Kombucha/ });
    reads = () => Response.json({ accountId: 'u1', products: [{ id: 'p1' }] });
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(listReads()).toBeGreaterThan(1));
    focusManager.setFocused(undefined);
    expect(screen.getByRole('button', { name: /^Kombucha/ })).toBeTruthy();
  });

  // FR-16: «a version before the known one» is asked before «the fields are already so».
  const FORMER = '2026-11-01T10:00:00.000Z';
  const answerOf = (values: Partial<OwnProduct>) => () =>
    Response.json({ accountId: 'u1', products: [product('p1', 'Kombucha', values)] });
  const edit = async () => {
    await openProduct();
    rename('Tea');
    press(texts.save);
  };
  const removePicture = async () => {
    stored = [product('p1', 'Kombucha', { hasPicture: true })];
    await openProduct();
    rename('Tea');
    press(texts.removePicture);
    press(texts.removePicture);
  };
  const remove = async () => {
    await openProduct();
    rename('Tea');
    press(texts.delete);
    press(texts.delete);
  };

  it.each([
    [
      'an edit, the fields already so',
      edit,
      { name: 'Tea', nameEn: 'Tea' },
      { name: 'Tea', nameEn: 'Tea', updatedAt: LATER },
      texts.saved,
    ],
    [
      'an edit, other fields',
      edit,
      { name: 'Sauerkraut', nameEn: 'Sauerkraut' },
      {},
      texts.notSaved,
    ],
    [
      '«Remove the picture», the picture already gone',
      removePicture,
      {},
      { updatedAt: LATER },
      texts.pictureRemoved,
    ],
    ['a deletion', remove, {}, {}, texts.notDeleted],
  ])(
    'of a former version after %s holds the draft and the version until a later read',
    async (_title, act_, former, present, told) => {
      writes = [
        () => {
          reads = answerOf({ ...former, updatedAt: FORMER });
          return lost();
        },
      ];
      await act_();
      const unknown = act_ === remove ? texts.unknownDelete : texts.unknownSave;
      expect(await screen.findByText(unknown)).toBeTruthy();
      press(texts.checkAgain);
      expect(await screen.findByText(unknown)).toBeTruthy();
      expect(screen.queryByText(told)).toBeNull();
      // The question of a deletion stands in the place of the fields: the draft tells what they hold.
      if (act_ !== remove) expect(nameField().value).toBe('Tea');
      expect(readDraft()).toMatchObject({ name: 'Tea', base: { updatedAt: VERSION } });
      reads = answerOf(present);
      fireEvent.click(await findButton(texts.checkAgain));
      expect(await screen.findByText(told)).toBeTruthy();
      expect(screen.queryByText(unknown)).toBeNull();
      expect(sent).toHaveLength(1);
    }
  );
});

// FR-16, the closed list: the status of an answer, the newest version the person has seen, and what
// the cards say. V1 is the version of the form, V2 and V3 are later ones.
describe('the closed list of FR-16', () => {
  const V2 = LATER;
  const V3 = '2026-12-03T10:00:00.000Z';
  const listOf =
    (name: string, updatedAt: string, status = 200) =>
    () =>
      Response.json(
        {
          accountId: 'u1',
          products: [product('p1', name, { hasPicture: true, updatedAt })],
        },
        { status }
      );
  const v1 = listOf('Kombucha', VERSION);
  const v2 = listOf('New tea', V2);
  /** A write whose answer is lost; the reads after it give `next`. */
  const lostThen = (next: Answer) => () => {
    reads = next;
    return lost();
  };

  /** The list is read in the background, as on a return to the window. */
  async function refetch(next: Answer) {
    reads = next;
    const before = listReads();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    await act(() => new Promise((done) => setTimeout(done, 20)));
    focusManager.setFocused(undefined);
  }

  async function open1() {
    stored = [product('p1', 'Kombucha', { hasPicture: true })];
    await openProduct();
    rename('Tea');
  }
  const save = () => press(texts.save);
  const removePicture = () => {
    press(texts.removePicture);
    press(texts.removePicture);
  };
  const remove = () => {
    press(texts.delete);
    press(texts.delete);
  };
  const PRESSES = [
    ['an edit', save, texts.unknownSave],
    ['«Remove the picture»', removePicture, texts.unknownSave],
    ['a deletion', remove, texts.unknownDelete],
  ] as const;

  /** What the person typed stands, and the list behind the form holds `row`. */
  async function keeps(row: string, typed = 'Tea', base = VERSION) {
    expect(readDraft()).toMatchObject({ name: typed, base: { updatedAt: base } });
    if (!screen.queryByLabelText(texts.nameLabel)) press(messages.en.common.cancel);
    expect(nameField().value).toBe(typed);
    press(messages.en.common.cancel);
    expect(await screen.findByRole('button', { name: new RegExp(`^${row}`) })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Kombucha/ })).toBeNull();
  }

  it('a deletion, then V2, then V1: unknown, V2 shown, the draft whole', async () => {
    writes = [lostThen(v2), lostThen(v1)];
    await open1();
    remove();
    expect(await screen.findByText(texts.notDeleted)).toBeTruthy();
    expect(screen.getByText('New tea')).toBeTruthy();
    press(texts.delete);
    expect(await screen.findByText(texts.unknownDelete)).toBeTruthy();
    expect(screen.queryByText(texts.notDeleted)).toBeNull();
    expect(screen.getByText('New tea')).toBeTruthy();
    expect(sent.map((one) => one.method)).toEqual(['DELETE', 'DELETE']);
    await keeps('New tea');
  });

  it.each([
    ['an edit', save],
    ['«Remove the picture»', removePicture],
  ])('%s twice, V2 then V1: unknown, the typed text whole', async (_title, write) => {
    writes = [lostThen(v2), lostThen(v1)];
    await open1();
    write();
    expect(await screen.findByText(texts.conflict)).toBeTruthy();
    write();
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    expect(sent.map((one) => one.body.updatedAt)).toEqual([VERSION, V2]);
    await keeps('New tea', 'Tea', V2);
  });

  it('an edit after a check that showed V2 sends the version of the form, and V1 is unknown', async () => {
    writes = [lostThen(v2), lostThen(v1)];
    await open1();
    remove();
    await screen.findByText(texts.notDeleted);
    press(messages.en.common.cancel);
    save();
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    expect(sent[1].body.updatedAt).toBe(VERSION);
    expect(sent).toHaveLength(2);
    await keeps('New tea');
  });

  it('a conflict that showed V2 counts after the form is closed and the list is not read', async () => {
    writes = [
      () => {
        reads = lost;
        return changed({ product: product('p1', 'New tea', { updatedAt: V2 }) })();
      },
      lostThen(v1),
    ];
    await open1();
    save();
    await screen.findByText(texts.conflict);
    press(messages.en.common.cancel);
    fireEvent.click(await screen.findByRole('button', { name: /^New tea/ }));
    remove();
    expect(await screen.findByText(texts.unknownDelete)).toBeTruthy();
  });

  it.each(PRESSES)(
    'V2 read in the background, then %s and a check that reads V1: unknown',
    async (_title, write, unknown) => {
      writes = [lostThen(v1)];
      await open1();
      await refetch(v2);
      write();
      expect(await screen.findByText(unknown)).toBeTruthy();
      expect(screen.queryByText(texts.notSaved)).toBeNull();
      expect(screen.queryByText(texts.notDeleted)).toBeNull();
      expect(sent).toHaveLength(1);
      if (sent[0].method === 'PATCH') expect(sent[0].body.updatedAt).toBe(VERSION);
      await keeps('New tea');
    }
  );

  it('a check that showed V2, then V1 read in the background: the list stays at V2', async () => {
    writes = [lostThen(v2)];
    await open1();
    remove();
    await screen.findByText(texts.notDeleted);
    await refetch(v1);
    expect(screen.getByText('New tea')).toBeTruthy();
    expect(sent).toHaveLength(1);
    await keeps('New tea');
  });

  it('V2 read while the check of V1 is under way: V1 does not replace it', async () => {
    const late = held();
    writes = [lostThen(late.answer)];
    await open1();
    save();
    await waitFor(() => expect(listReads()).toBe(2));
    await refetch(v2);
    await late.release(v1);
    // The boundary was taken at the press, so this check still answers by the table.
    expect(await screen.findByText(texts.notSaved)).toBeTruthy();
    expect(sent).toHaveLength(1);
    // The next press knows V2: the same former read proves nothing now.
    writes = [lostThen(v1)];
    save();
    expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
    await keeps('New tea');
  });

  it.each([
    ['200', 200, { accountId: 'u1', product: patched() }],
    ['409 changed', 409, null],
  ])(
    'PATCH %s with a version before the one in the list: the list is read',
    async (_title, status, body) => {
      writes = [
        () => {
          reads = v1;
          return body
            ? Response.json(body, { status })
            : changed({ product: patched({ name: 'Sauerkraut' }) })();
        },
      ];
      await open1();
      await refetch(listOf('New tea', V3));
      save();
      expect(await screen.findByText(texts.unknownSave)).toBeTruthy();
      expect(screen.queryByText(texts.saved)).toBeNull();
      expect(screen.queryByText(texts.conflict)).toBeNull();
      await keeps('New tea');
    }
  );

  const empty206: Answer = () => Response.json({ accountId: 'u1', products: [] }, { status: 206 });
  const partial: [string, Answer][] = [
    ['an empty', empty206],
    ['a non-empty', listOf('Sauerkraut', V3, 206)],
  ];

  describe.each(partial)('a 206 with %s list', (_title, answer) => {
    it.each(PRESSES)('after %s leaves the outcome unknown', async (_what, write, unknown) => {
      writes = [lostThen(answer)];
      await open1();
      write();
      expect(await screen.findByText(unknown)).toBeTruthy();
      expect(screen.queryByText(texts.gone)).toBeNull();
      expect(screen.queryByText(texts.deleted)).toBeNull();
      expect(sent).toHaveLength(1);
      expect(readDraft()).toMatchObject({ name: 'Tea', base: { updatedAt: VERSION } });
      if (!screen.queryByLabelText(texts.nameLabel)) press(messages.en.common.cancel);
      expect(nameField().value).toBe('Tea');
      press(messages.en.common.cancel);
      expect(await screen.findByRole('button', { name: /^Kombucha/ })).toBeTruthy();
    });

    it('is no list to show', async () => {
      reads = answer;
      await openList();
      expect(await findButton(messages.en.common.loadState.retry)).toBeTruthy();
      expect(screen.queryByText(texts.empty)).toBeNull();
      expect(screen.queryByRole('list', { name: texts.title })).toBeNull();
    });
  });

  const variant = (id: string, name: string) => ({
    id,
    name,
    nameEn: name,
    nameEs: null,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    isOwn: false,
  });
  const offered = (cards: object[]) => async () => {
    writes = [choice({ cards })];
    await open1();
    save();
  };
  const two = (first: string, second: string) => [
    { ...similar, match: first },
    { ...similar, id: 'pear', name: 'Груша', nameEn: 'Pear', match: second },
  ];

  it.each([
    ['all of the name itself', two('exact', 'exact'), false],
    ['all similar', two('words', 'fuzzy'), true],
  ])('cards %s: «Keep my name» follows them', async (_title, cards, button_) => {
    await offered(cards)();
    expect(await screen.findByRole('list', { name: texts.cards })).toBeTruthy();
    expect(!!screen.queryByRole('button', { name: texts.keepMine })).toBe(button_);
  });

  it.each([
    ['cards of the name and similar ones together', two('exact', 'fuzzy')],
    [
      'a found variant that is not of its card',
      [{ ...similar, variants: [variant('v1', 'Gala')], matchedVariant: { id: 'v2' } }],
    ],
  ])('%s: the list is read', async (_title, cards) => {
    await offered(cards)();
    expect(await screen.findByText(texts.notSaved)).toBeTruthy();
    expect(screen.queryByRole('list', { name: texts.cards })).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('shows the found variant as the list of its card has it', async () => {
    await offered([
      {
        ...similar,
        variants: [variant('v1', 'Gala')],
        matchedVariant: variant('v1', 'Fuji'),
      },
    ])();
    const cards = await screen.findByRole('list', { name: texts.cards });
    expect(cards.textContent).toContain('Gala');
    expect(cards.textContent).not.toContain('Fuji');
  });
});
