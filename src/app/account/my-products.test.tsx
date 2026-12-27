import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import type { OwnProduct } from '@/lib/own-product';
import { readDraft } from '@/lib/own-product-draft';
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
          id: 'u1',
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
  return Response.json({ product: stored[0] });
};

describe('the row of the account page', () => {
  it('has the number of products once it is known, and no number while it is not', async () => {
    let release = () => {};
    reads = () => new Promise<Response>((resolve) => (release = () => resolve(listAnswer())));
    open();
    expect((await rowButton()).textContent).toBe(texts.title);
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
    categoryId: 'fruit',
    category: CATEGORIES[0],
    imageUrl: null,
    variants: [],
    match: 'exact',
    matchedVariant: null,
  };

  it.each([
    [false, texts.taken],
    [true, texts.similar],
  ])('shows the card of a name that is taken or similar (may reject: %s)', async (can, text) => {
    writes = [
      json({ code: 'PRODUCT_CHOICE_REQUIRED', error: 'x', cards: [card], canReject: can }, 409),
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
      json({ code: 'PRODUCT_CHANGED', error: 'x', product: now }, 409),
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
        return Response.json({ product: stored[1] });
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
        return Response.json({ success: true });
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
