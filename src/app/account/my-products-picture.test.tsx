// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import type { Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import type { OwnProduct } from '@/lib/own-product';
import { personalPicturePath } from '@/lib/personal-picture-path';
import { resetPersonalPicture, usePersonalPicture } from '@/store/personalPicture';
import { WithQueryClient } from '@/test/with-query-client';

// AC-22, AC-26, AC-27 and AC-29 of AGE-2090, part 2: a new picture for an own product, from «My
// products». The server is a fake of the routes of the products and of the pictures.

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => nav }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ status: 'authenticated', data: { user: { id: 'u1' } } }),
  signOut: vi.fn(async () => undefined),
  signIn: vi.fn(),
  getProviders: vi.fn(async () => ({})),
}));
vi.mock('@/lib/reduce-model-photo', () => ({
  reduceModelPhoto: vi.fn(async () => ({ blob: new Blob(['photo'], { type: 'image/jpeg' }) })),
}));

import AccountPage from './page';

const texts = messages.en.account.products;
const panel = messages.en.catalog.personalPicture;
const VERSION = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';
const LATEST = '2026-12-03T10:00:00.000Z';
const LIST_URL = '/api/account/products';

const A = 'a'.repeat(43);
const B = 'b'.repeat(43);
const OLD = 'o'.repeat(43);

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
const withPicture = (token: string, values: Partial<OwnProduct> = {}) => ({
  imageUrl: personalPicturePath(token),
  hasPicture: true,
  ...values,
});
const draftOf = (token = A, values: object = {}) => ({
  token,
  imageUrl: personalPicturePath(token),
  name: 'Kombucha',
  source: 'text' as const,
  expiresAt: '2027-01-02T10:00:00.000Z',
  ...values,
});

type Info = {
  enabled: boolean;
  draft: ReturnType<typeof draftOf> | null;
  attempts: unknown;
  usedUp: { code: string; message: string; until: string } | null;
};
type Answer = () => Response | Promise<Response>;

let stored: OwnProduct[];
let accountId: string;
let info: Info;
let infoAnswer: Answer | null;
let reads: Answer | null;
let writes: Answer[];
let presses: Answer[];
let outcomes: Answer[];
let requests: { method: string; url: string; body?: any; form?: FormData }[];
const beacon = vi.fn();

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, { status, headers });
const answering =
  (body: unknown, status = 200, headers?: Record<string, string>) =>
  () =>
    json(body, status, headers);
const lost: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
const refusal = (status: number, code: string, error = 'server text') =>
  answering({ code, error }, status);
const drawn =
  (draft = draftOf()) =>
  () => {
    info.draft = draft;
    return json({ outcome: 'stored', picture: { state: 'draft', draft } });
  };
/** A write that puts the picture of `token` on the first product. */
const put =
  (token = A) =>
  () => {
    stored = [{ ...stored[0], ...withPicture(token, { updatedAt: LATER }) }, ...stored.slice(1)];
    info.draft = null;
    return json({ accountId, product: stored[0] });
  };
const held = (answer: Answer) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { answer: () => gate.then(answer), release: () => act(async () => release()) };
};

const patches = () => requests.filter(({ method }) => method === 'PATCH');
const pressed = () =>
  requests.filter(({ method, url }) => method === 'POST' && url === '/api/personal-emoji');
const asked = () => requests.filter(({ url }) => url === '/api/personal-emoji/outcome');
const infoReads = () =>
  requests.filter(({ method, url }) => method === 'GET' && url === '/api/personal-emoji').length;

beforeEach(() => {
  resetPersonalPicture();
  sessionStorage.clear();
  stored = [
    product('p1', 'Kombucha', withPicture(OLD)),
    product('p2', 'Peanut'),
    product('p3', 'Quince'),
  ];
  accountId = 'u1';
  info = { enabled: true, draft: null, attempts: { limit: 10, left: 7 }, usedUp: null };
  infoAnswer = null;
  reads = null;
  writes = [];
  presses = [];
  outcomes = [];
  requests = [];
  beacon.mockReset();
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: () => 'blob:chosen', revokeObjectURL: vi.fn() })
  );
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      requests.push({
        method,
        url,
        ...(init?.body instanceof FormData && { form: init.body }),
        ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) }),
      });
      if (url === '/api/personal-emoji') {
        if (method === 'GET') return (infoAnswer ?? answering(info))();
        return presses.shift()!();
      }
      if (url === '/api/personal-emoji/outcome') return outcomes.shift()!();
      if (method !== 'GET') return writes.shift()!();
      if (url === LIST_URL) return (reads ?? (() => json({ accountId, products: stored })))();
      if (url === '/api/categories') {
        return json([{ id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta' }]);
      }
      return json({
        user: {
          id: accountId,
          email: 'user@example.com',
          name: 'Alice',
          role: 'USER',
          createdAt: '2026-11-20T10:00:00.000Z',
          hasPassword: true,
          hasGoogle: false,
          isGuest: false,
          isOnlyAdmin: false,
        },
      });
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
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
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const noButton = (name: string | RegExp) => screen.queryByRole('button', { name });
const findButton = (name: string | RegExp) => screen.findByRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const heading = () => within(screen.getByRole('dialog')).getAllByRole('heading')[0].textContent;
const nameField = () => screen.getByRole('textbox', { name: panel.nameLabel }) as HTMLInputElement;
const image = (src: string) => document.querySelector(`img[src*="${src.slice(-43)}"]`);
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** The page is looked at again: the lists that are on the screen are read anew. */
const reread = () =>
  act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
const reloadInfo = () => act(() => usePersonalPicture.getState().load());

async function openProduct(name = 'Kombucha') {
  fireEvent.click(await findButton(new RegExp(`^${texts.title}`)));
  fireEvent.click(await findButton(new RegExp(`^${name}`)));
}
async function openPictures(name = 'Kombucha', opener = texts.replacePicture) {
  await openProduct(name);
  fireEvent.click(await findButton(opener));
}
/** The screen with a ready draft, up to the question about the old picture. */
async function askToReplace() {
  info.draft = draftOf();
  await openPictures();
  fireEvent.click(await findButton(panel.put));
  expect(screen.getByText(texts.replaceText)).toBeTruthy();
}

describe('the way to a new picture (AC-26)', () => {
  it.each([
    ['with a picture', 'Kombucha', texts.replacePicture],
    ['without one', 'Peanut', texts.createPicture],
  ])('is offered for a product %s, with the numbers of the server', async (_, name, opener) => {
    info.attempts = { limit: 31, left: 4 };
    open();
    await openProduct(name);
    expect(await findButton(opener)).toBeTruthy();
    expect(screen.getByText('New pictures left this month: 4 of 31')).toBeTruthy();
  });

  it.each([
    ['the pictures are switched off', () => (info.enabled = false)],
    ['the answer has not come', () => (infoAnswer = () => new Promise<Response>(() => {}))],
    ['the answer cannot be read at the start', () => (infoAnswer = answering({}, 500))],
  ])('is absent, button and line, while %s', async (_, arrange) => {
    arrange();
    open();
    await openProduct();
    await waitFor(() => expect(infoReads()).toBeGreaterThan(0));
    await act(async () => undefined);
    expect(noButton(texts.replacePicture)).toBeNull();
    expect(screen.queryByText(/New pictures left/)).toBeNull();
    expect(screen.queryByText(panel.loadFailed)).toBeNull();
  });

  it.each([
    ['nothing', null],
    ['not numbers', { limit: '10', left: '7' }],
  ])('has no line with a number when the attempts are %s', async (_, attempts) => {
    info.attempts = attempts;
    open();
    await openProduct();
    expect(await findButton(texts.replacePicture)).toBeTruthy();
    expect(screen.queryByText(/New pictures left/)).toBeNull();
  });

  it('tells and asks again when it was offered before and cannot be read now', async () => {
    open();
    await openProduct();
    await findButton(texts.replacePicture);
    infoAnswer = answering({}, 500);
    await reloadInfo();
    expect(screen.getByText(panel.loadFailed)).toBeTruthy();
    expect(noButton(texts.replacePicture)).toBeNull();
    infoAnswer = null;
    press(panel.retry);
    expect(await findButton(texts.replacePicture)).toBeTruthy();
  });

  it('keeps the typed name of the product, and puts the saved one into the field', async () => {
    open();
    await openProduct();
    fireEvent.change(screen.getByLabelText(texts.nameLabel), { target: { value: 'Typed only' } });
    fireEvent.click(await findButton(texts.replacePicture));
    expect(nameField().value).toBe('Kombucha');
    fireEvent.change(nameField(), { target: { value: 'For the drawing' } });
    press(panel.back);
    expect((screen.getByLabelText(texts.nameLabel) as HTMLTextAreaElement).value).toBe(
      'Typed only'
    );
    await waitFor(() => expect(document.activeElement).toBe(button(texts.replacePicture)));
    expect(patches()).toHaveLength(0);
  });
});

describe('the screen of a new picture (AC-26)', () => {
  it.each([
    ['the attempts', 'personal_attempts_used_up'],
    ['the share of the month', 'personal_share_used_up'],
  ])('with %s used up: says why, draws nothing, puts the ready one', async (_, code) => {
    info.attempts = { limit: 10, left: 0 };
    info.usedUp = { code, message: 'x', until: '2027-01-01T00:00:00.000Z' };
    info.draft = draftOf();
    writes = [put()];
    open();
    await openPictures('Peanut', texts.createPicture);
    expect(screen.getByText('New pictures left this month: 0 of 10')).toBeTruthy();
    expect(
      screen.getAllByRole('status').some((one) => /2027|January|Jan/.test(one.textContent!))
    ).toBe(true);
    expect((button(panel.another) as HTMLButtonElement).disabled).toBe(true);
    press(panel.put);
    await waitFor(() => expect(patches()).toHaveLength(1));
  });

  it('waits for a picture, may be closed, and shows the result when it is opened again', async () => {
    const gate = held(drawn());
    presses = [gate.answer];
    open();
    await openPictures();
    press(panel.create);
    expect(screen.getByText(panel.drawingClose)).toBeTruthy();
    // The cross is one step back here, as on the other views of the window.
    press(messages.en.common.close);
    fireEvent.click(await findButton(texts.replacePicture));
    expect(screen.getByText(panel.drawingClose)).toBeTruthy();
    await gate.release();
    expect(await findButton(panel.put)).toBeTruthy();
    expect(patches()).toHaveLength(0);
  });
  it.each([
    [
      'a refusal',
      refusal(502, 'personal_google_unavailable'),
      messages.en.api.personalEmoji.googleUnavailable,
    ],
    ['signed out', refusal(401, 'x'), panel.errors.signed_out],
  ])('says %s of a press with the words of the window of a new item', async (_, answer, words) => {
    presses = [answer];
    open();
    await openPictures();
    press(panel.create);
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it('says that the product is gone once the list tells so', async () => {
    presses = [
      () => {
        stored = stored.slice(1);
        return refusal(404, 'personal_product_gone')();
      },
    ];
    open();
    await openPictures();
    press(panel.create);
    expect(await screen.findByText(texts.gone)).toBeTruthy();
    expect(noButton(/^Kombucha/)).toBeNull();
  });

  it('shows the new picture beside the present one, and puts nothing by itself', async () => {
    // A draft made by another window, before this one was opened.
    info.draft = draftOf(A, { name: 'Sour drink' });
    open();
    await openPictures();
    expect(heading()).toBe(texts.pictureNewTitle);
    expect(image(personalPicturePath(A))).toBeTruthy();
    expect(image(personalPicturePath(OLD))).toBeTruthy();
    expect(screen.getByText('Drawn from the name “Sour drink”')).toBeTruthy();
    expect(screen.getByText(/The picture is kept until/)).toBeTruthy();
    expect(screen.getByText(panel.anotherCost)).toBeTruthy();
    expect(button(panel.another)).toBeTruthy();
    expect(button(panel.put)).toBeTruthy();
    expect(noButton(panel.save)).toBeNull();
    expect(patches()).toHaveLength(0);
  });

  it('tells no name for a picture from a photo', async () => {
    info.draft = draftOf(A, { source: 'photo', name: 'Seen on the photo' });
    open();
    await openPictures();
    expect(screen.queryByText(/Drawn from the name/)).toBeNull();
  });
});

describe('putting the picture (AC-26, AC-27)', () => {
  it('asks about the old picture, and «Cancel» sends nothing', async () => {
    open();
    await askToReplace();
    expect(heading()).toBe(texts.replaceTitle);
    expect(image(personalPicturePath(OLD))).toBeTruthy();
    expect(image(personalPicturePath(A))).toBeTruthy();
    press(messages.en.common.cancel);
    await waitFor(() => expect(document.activeElement).toBe(button(panel.put)));
    expect(patches()).toHaveLength(0);
  });

  it('steps back one view at a time with Escape, the focus on what opened it', async () => {
    open();
    await askToReplace();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(button(panel.put)));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(button(texts.replacePicture)));
    expect(patches()).toHaveLength(0);
  });

  it('is busy while it is sent: one request, and no way out', async () => {
    const gate = held(put());
    writes = [gate.answer];
    open();
    await askToReplace();
    press(texts.replacePicture);
    press(panel.putting);
    press(panel.putting);
    expect((button(messages.en.common.cancel) as HTMLButtonElement).disabled).toBe(true);
    expect((button(messages.en.common.close) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByText(texts.replaceText)).toBeTruthy();
    expect(patches()).toHaveLength(1);
    await gate.release();
    expect(await screen.findByText(texts.pictureSet)).toBeTruthy();
  });

  it('shows the form with the new picture and reads what is left again', async () => {
    writes = [put()];
    open();
    await askToReplace();
    const before = infoReads();
    info.attempts = { limit: 10, left: 6 };
    press(texts.replacePicture);
    const done = await screen.findByText(texts.pictureSet);
    expect(done.getAttribute('role')).toBe('status');
    expect(patches()[0]).toMatchObject({
      url: `${LIST_URL}/p1`,
      body: { pictureToken: A, updatedAt: VERSION },
    });
    expect(image(personalPicturePath(A))).toBeTruthy();
    expect(infoReads()).toBeGreaterThan(before);
    expect(await screen.findByText('New pictures left this month: 6 of 10')).toBeTruthy();
    expect(usePersonalPicture.getState().info?.draft).toBeNull();
    expect(beacon).not.toHaveBeenCalled();
    // Nothing but the routes of the account and of the pictures hears of the token.
    expect(
      requests
        .filter((one) => JSON.stringify(one).includes(A))
        .every(({ url }) => url === `${LIST_URL}/p1`)
    ).toBe(true);
  });

  it('asks nothing for a product without a picture', async () => {
    info.draft = draftOf();
    writes = [
      () => {
        stored = [stored[0], { ...stored[1], ...withPicture(A, { updatedAt: LATER }) }, stored[2]];
        return json({ accountId, product: stored[1] });
      },
    ];
    open();
    await openPictures('Peanut', texts.createPicture);
    press(panel.put);
    expect(await screen.findByText(texts.pictureSet)).toBeTruthy();
    expect(patches()[0].body).toEqual({ pictureToken: A, updatedAt: VERSION });
  });

  it.each([
    [
      'another draft took the place of the new one',
      async () => {
        info.draft = draftOf(B);
        await reloadInfo();
      },
      { pictureToken: B, updatedAt: VERSION },
    ],
    [
      'the picture of the product changed',
      async () => {
        stored[0] = { ...stored[0], ...withPicture('n'.repeat(43), { updatedAt: LATER }) };
        await reread();
      },
      { pictureToken: A, updatedAt: LATER },
    ],
  ])('takes the question back when %s (FR-25)', async (_, change, next) => {
    writes = [put(next.pictureToken)];
    open();
    await askToReplace();
    await change();
    expect(await screen.findByText(texts.pairChanged)).toBeTruthy();
    expect(screen.queryByText(texts.replaceText)).toBeNull();
    expect(patches()).toHaveLength(0);
    press(panel.put);
    press(texts.replacePicture);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual(next);
  });

  it('asks about a picture that appeared while there was none (FR-25)', async () => {
    info.draft = draftOf();
    open();
    await openPictures('Peanut', texts.createPicture);
    stored[1] = { ...stored[1], ...withPicture(OLD, { updatedAt: LATER }) };
    await reread();
    await waitFor(() => expect(image(personalPicturePath(OLD))).toBeTruthy());
    press(panel.put);
    expect(screen.getByText(texts.replaceText)).toBeTruthy();
    expect(patches()).toHaveLength(0);
  });
});

describe('what an answer proves about a put (AC-27)', () => {
  const change = async (answer: Answer) => {
    writes = [answer];
    open();
    await askToReplace();
    press(texts.replacePicture);
  };
  const newer = withPicture('n'.repeat(43), { updatedAt: LATER });

  it('shows the present picture beside the new one after a change in another tab', async () => {
    writes = [];
    await change(() => {
      stored[0] = { ...stored[0], ...newer };
      return json({ code: 'PRODUCT_CHANGED', error: 'x', accountId, product: stored[0] }, 409);
    });
    expect(await screen.findByText(texts.pictureConflict)).toBeTruthy();
    expect(image(personalPicturePath('n'.repeat(43)))).toBeTruthy();
    expect(image(personalPicturePath(A))).toBeTruthy();
    expect(patches()).toHaveLength(1);
    writes = [put()];
    press(panel.put);
    press(texts.replacePicture);
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1].body).toEqual({ pictureToken: A, updatedAt: LATER });
  });

  it.each([
    ['is too old', 'pictureExpired'],
    ['was replaced', 'pictureReplaced'],
  ])('says why a draft that %s cannot be put, and reads it again', async (_, key) => {
    await change(() => {
      info.draft = null;
      return refusal(409, 'PICTURE_NOT_AVAILABLE', key)();
    });
    expect(await screen.findByText(key)).toBeTruthy();
    expect(await findButton(panel.create)).toBeTruthy();
    expect(noButton(panel.put)).toBeNull();
    press(panel.back);
    expect(image(personalPicturePath(OLD))).toBeTruthy();
  });

  it.each([
    ['the network is lost', lost],
    ['the answer cannot be read', () => new Response('<html>', { status: 200 })],
    [
      'the 200 has the picture of another token',
      () => json({ accountId, product: { ...stored[0], ...newer } }),
    ],
    ['a 206', () => json({ accountId, product: stored[0] }, 206)],
    ['a 500 without a code', answering({ error: 'x' }, 500)],
  ] as [string, Answer][])('reads the list when %s: not put', async (_, answer) => {
    await change(answer);
    expect(await screen.findByText(texts.notPut)).toBeTruthy();
    expect(image(personalPicturePath(A))).toBeTruthy();
    expect(patches()).toHaveLength(1);
  });

  it('tells success when the lost put had gone through', async () => {
    await change(() => {
      put()();
      return lost();
    });
    expect(await screen.findByText(texts.pictureSet)).toBeTruthy();
    expect(patches()).toHaveLength(1);
  });

  it('says «we do not know» while the list cannot be read, and may be closed', async () => {
    await change(() => {
      reads = lost;
      return lost();
    });
    expect(await screen.findByText(texts.unknownPicture)).toBeTruthy();
    press(texts.checkAgain);
    expect(await screen.findByText(texts.unknownPicture)).toBeTruthy();
    reads = answering({ error: 'x' }, 401);
    fireEvent.click(await findButton(texts.checkAgain));
    expect(await screen.findByText(texts.unknownPicture)).toBeTruthy();
    expect((button(messages.en.common.close) as HTMLButtonElement).disabled).toBe(false);
    reads = null;
    fireEvent.click(await findButton(texts.checkAgain));
    expect(await screen.findByText(texts.notPut)).toBeTruthy();
    expect(patches()).toHaveLength(1);
  });

  it('shows the list of another account, with no success', async () => {
    await change(() => {
      accountId = 'u2';
      stored = [product('q1', 'Their product')];
      return lost();
    });
    expect(await findButton(/^Their product/)).toBeTruthy();
    expect(screen.queryByText(texts.pictureSet)).toBeNull();
  });

  it('says that the product is gone', async () => {
    await change(() => {
      stored = stored.slice(1);
      return lost();
    });
    expect(await screen.findByText(texts.gone)).toBeTruthy();
  });

  it('calls a later version without the picture a conflict', async () => {
    await change(() => {
      stored[0] = { ...stored[0], ...newer };
      return lost();
    });
    expect(await screen.findByText(texts.pictureConflict)).toBeTruthy();
    expect(patches()).toHaveLength(1);
  });

  it('believes no version before the one that was seen: V1 → V2 → V1', async () => {
    const first = stored;
    await change(() => {
      stored = [{ ...stored[0], ...newer }, ...stored.slice(1)];
      return json({ code: 'PRODUCT_CHANGED', error: 'x', accountId, product: stored[0] }, 409);
    });
    await screen.findByText(texts.pictureConflict);
    writes = [
      () => {
        // An answer and a list of the former version, as a stale copy would give them.
        stored = first.map((one) => (one.id === 'p1' ? { ...one, ...withPicture(A) } : one));
        return json({ accountId, product: stored[0] });
      },
    ];
    press(panel.put);
    press(texts.replacePicture);
    expect(await screen.findByText(texts.unknownPicture)).toBeTruthy();
    expect(screen.queryByText(texts.pictureSet)).toBeNull();
  });

  it.each([
    ['the sign-in has ended', answering({ error: 'x' }, 401), texts.signedOut],
    [
      'there are too many changes',
      answering({ error: 'Too many requests.' }, 429, { 'Retry-After': '61' }),
      'Too many requests. Try again in 2 min.',
    ],
    ['the server is busy', refusal(503, 'PRODUCT_BUSY', 'Busy now.'), 'Busy now.'],
  ])('tells that %s, with the old picture in place', async (_, answer, words) => {
    await change(answer);
    expect(await screen.findByText(words)).toBeTruthy();
    expect(image(personalPicturePath(OLD))).toBeTruthy();
    expect(usePersonalPicture.getState().info?.draft?.token).toBe(A);
  });

  it('sends the same pair again after a busy server, only on the press', async () => {
    await change(refusal(503, 'PRODUCT_BUSY', 'Busy now.'));
    const again = await findButton(texts.again);
    writes = [put()];
    expect(patches()).toHaveLength(1);
    fireEvent.click(again);
    await screen.findByText(texts.pictureSet);
    expect(patches()[1].body).toEqual(patches()[0].body);
  });

  it('does not take «no picture» for the answer to a removal', async () => {
    writes = [refusal(409, 'PICTURE_NOT_AVAILABLE', 'no such thing')];
    open();
    await openProduct();
    press(texts.removePicture);
    press(texts.removePicture);
    expect(await screen.findByText(texts.notSaved)).toBeTruthy();
    expect(screen.queryByText('no such thing')).toBeNull();
  });
});

describe('the product of a press (AC-22)', () => {
  it('stays the one it was sent with, wherever the person goes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    presses = [lost];
    outcomes = [lost, lost, lost, lost];
    open();
    await openPictures('Kombucha');
    press(panel.create);
    await later(20_000);
    const fields = (form: FormData) => Object.fromEntries(form.entries());
    const first = fields(pressed()[0].form!);
    expect(first).toMatchObject({ productId: 'p1', name: 'Kombucha' });

    // Another product: asking again still asks about the first one.
    press(panel.back);
    press(messages.en.common.cancel);
    fireEvent.click(await findButton(/^Peanut/));
    fireEvent.click(await findButton(texts.createPicture));
    outcomes = [lost, lost, lost];
    press(panel.check);
    await later(20_000);
    expect(asked().length).toBeGreaterThan(3);
    for (const one of asked()) expect(fields(one.form!)).toEqual(first);

    // The window of a new item: the same words without a product are another press.
    presses = [lost];
    outcomes = [lost, lost, lost];
    act(() => usePersonalPicture.getState().changeOrRetry());
    act(() => {
      usePersonalPicture.getState().setName('Kombucha');
      void usePersonalPicture.getState().startPress('fruit');
    });
    await later(20_000);
    const added = fields(pressed()[1].form!);
    expect(added.productId).toBeUndefined();
    expect(added.id).not.toBe(first.id);
  });

  it('repeats a lost press of this product with its id, and a press of another has its own', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    presses = [lost, drawn()];
    outcomes = [lost, lost, lost];
    open();
    await openPictures('Kombucha');
    press(panel.create);
    await later(20_000);
    press(panel.changeOrRetry);
    press(panel.back);
    fireEvent.click(await findButton(texts.replacePicture));
    press(panel.create);
    await waitFor(() => expect(pressed()).toHaveLength(2));
    const [one, two] = pressed().map(({ form }) => Object.fromEntries(form!.entries()));
    expect(two).toEqual(one);
  });
});

describe('what an unknown press of one product means at another (FR-17, FR-22)', () => {
  const fields = (form: FormData) => Object.fromEntries(form.entries());
  /** From the screen of one product back to the list and into the screen of another. */
  const goTo = async (name: string, opener: string) => {
    press(panel.back);
    press(messages.en.common.cancel);
    fireEvent.click(await findButton(new RegExp(`^${name}`)));
    fireEvent.click(await findButton(opener));
  };
  const loseAPress = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    presses = [lost];
    outcomes = [lost, lost, lost];
    open();
    await openPictures('Kombucha');
    fireEvent.change(nameField(), { target: { value: 'Sour drink' } });
    press(panel.create);
    await later(20_000);
  };

  it('promises a free repeat only where the press would be the same one', async () => {
    await loseAPress();
    press(panel.changeOrRetry);
    expect(screen.getByText(panel.lastUnknown)).toBeTruthy();

    await goTo('Peanut', texts.createPicture);
    expect(screen.queryByText(panel.lastUnknown)).toBeNull();
    expect(screen.getByText(panel.lastUnknownElsewhere)).toBeTruthy();
    expect(nameField().value).toBe('Peanut');

    await goTo('Kombucha', texts.replacePicture);
    expect(screen.getByText(panel.lastUnknown)).toBeTruthy();
    expect(nameField().value).toBe('Sour drink');
    presses = [drawn()];
    press(panel.create);
    await waitFor(() => expect(pressed()).toHaveLength(2));
    expect(fields(pressed()[1].form!)).toEqual(fields(pressed()[0].form!));
  });

  it('keeps the words of its own product when the person goes on from it elsewhere', async () => {
    await loseAPress();
    await goTo('Peanut', texts.createPicture);
    press(panel.changeOrRetry);
    expect(nameField().value).toBe('Peanut');
    expect(screen.getByText(panel.lastUnknownElsewhere)).toBeTruthy();
    expect(button(panel.create).getAttribute('aria-describedby')).toBe(
      screen.getByText(panel.lastUnknownElsewhere).id
    );
  });

  it('says so about a press of the window of a new item too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    presses = [lost];
    outcomes = [lost, lost, lost];
    open();
    await openProduct();
    act(() => {
      usePersonalPicture.getState().setName('Jelly');
      void usePersonalPicture.getState().startPress('fruit');
    });
    await later(20_000);
    act(() => usePersonalPicture.getState().changeOrRetry());
    fireEvent.click(await findButton(texts.replacePicture));
    expect(screen.getByText(panel.lastUnknownElsewhere)).toBeTruthy();
    expect(nameField().value).toBe('Kombucha');
    // And back in that window its own words are there, for the free repeat.
    press(panel.back);
    expect(usePersonalPicture.getState().form.name).toBe('Jelly');
  });
});

// Poco on PR 305: nothing of an answer about pictures reaches the screen unchecked.
const BAD_NUMBERS = [
  ['more left than the limit', { limit: 3, left: 4 }],
  ['a negative rest', { limit: 3, left: -1 }],
  ['a part of a rest', { limit: 3, left: 1.5 }],
] as const;
const noNumbers = () => expect(screen.queryByText(/New pictures left/)).toBeNull();

describe('numbers of attempts that cannot be (FR-21, AC-26)', () => {
  it.each(BAD_NUMBERS)('are on neither screen of a product: %s', async (_, attempts) => {
    info.attempts = attempts;
    open();
    await openProduct();
    fireEvent.click(await findButton(texts.replacePicture));
    expect(nameField().value).toBe('Kombucha');
    noNumbers();
    press(panel.back);
    expect(await findButton(texts.replacePicture)).toBeTruthy();
    noNumbers();
  });

  it.each([
    { limit: 3, left: 0 },
    { limit: 3, left: 3 },
    { limit: 0, left: 0 },
  ])('that can be are written as before: %j', async (attempts) => {
    info.attempts = attempts;
    open();
    await openProduct();
    const line = `New pictures left this month: ${attempts.left} of ${attempts.limit}`;
    expect(await screen.findByText(line)).toBeTruthy();
  });

  it('do not leave the former numbers on the screen', async () => {
    open();
    await openProduct();
    expect(await screen.findByText('New pictures left this month: 7 of 10')).toBeTruthy();
    info.attempts = { limit: 10, left: -1 };
    await reloadInfo();
    expect(button(texts.replacePicture)).toBeTruthy();
    noNumbers();
  });
});

const ELSEWHERE = { imageUrl: personalPicturePath(B) };
const BAD_DRAFTS = [
  ['the address of another draft', ELSEWHERE],
  ['an expiry that is no date', { expiresAt: 'soon' }],
] as const;
const answeredWith = (draft: ReturnType<typeof draftOf>) =>
  answering({ outcome: 'stored', picture: { state: 'draft', draft } });

describe('a draft that cannot be understood (FR-25, AC-27)', () => {
  it.each(BAD_DRAFTS)('is not offered when it comes first: %s', async (_, over) => {
    info.draft = draftOf(A, over);
    open();
    await openProduct();
    await waitFor(() => expect(infoReads()).toBeGreaterThan(0));
    await act(async () => undefined);
    expect(noButton(texts.replacePicture)).toBeNull();
    expect(noButton(panel.put)).toBeNull();
    expect(image(A)).toBeNull();
  });

  it.each(BAD_DRAFTS)('leaves the good pair of the screen as it was: %s', async (_, over) => {
    open();
    await askToReplace();
    // A newer draft; for the first case the address is of the one that is on the screen.
    info.draft = draftOf(B, 'imageUrl' in over ? { imageUrl: personalPicturePath(A) } : over);
    await reloadInfo();
    expect(image(A)).toBeTruthy();
    expect(screen.getByText(texts.replaceText)).toBeTruthy();
    writes = [put()];
    press(texts.replacePicture);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body.pictureToken).toBe(A);
  });

  it.each(BAD_DRAFTS)(
    'after a press is asked about and never pressed again: %s',
    async (_, over) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      presses = [answeredWith(draftOf(A, over))];
      outcomes = Array(3).fill(answeredWith(draftOf(A, over)));
      open();
      await openPictures();
      press(panel.create);
      await waitFor(() => expect(screen.getAllByText(panel.checking).length).toBeGreaterThan(0));
      await later(1_000);
      await later(3_000);
      await later(8_000);
      expect(await screen.findByText(panel.unknownOutcome)).toBeTruthy();
      expect(pressed()).toHaveLength(1);
      expect(asked()).toHaveLength(3);
      expect(noButton(panel.put)).toBeNull();
    }
  );
});
