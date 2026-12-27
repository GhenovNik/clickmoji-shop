import { afterEach, describe, expect, it, vi } from 'vitest';
import { askOutcome, fetchInfo, sendPress, sendSave } from '@/lib/personal-picture-client';
import { personalPicturePath } from '@/lib/personal-picture-path';
import { productCard } from '@/test/product-cards';

// What the browser takes from an answer about personal pictures (AGE-2090, FR-21, FR-25, AC-26,
// AC-27). The answers of the real routes are read in personal-emoji.integration.test.ts.

const TOKEN = 'Ab0_-'.padEnd(43, 'a');
const OTHER = 'b'.repeat(43);
const draft = (over: object = {}) => ({
  token: TOKEN,
  imageUrl: personalPicturePath(TOKEN),
  name: 'Kombucha',
  source: 'text',
  expiresAt: '2027-01-02T10:00:00.000Z',
  ...over,
});
const info = (over: object = {}) => ({
  enabled: true,
  draft: null,
  attempts: { limit: 10, left: 7 },
  usedUp: null,
  ...over,
});
const press = {
  id: 'id',
  form: 'text' as const,
  categoryId: 'fruit',
  name: 'Kombucha',
  hint: '',
  photo: null,
};
const answers = (body: unknown, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status }))
  );
const read = (body: object) => {
  answers(body);
  return fetchInfo();
};
const attemptsOf = async (attempts: unknown) => {
  const answer = await read(info({ attempts }));
  if (!answer || typeof answer === 'string') throw new Error(`unreadable: ${answer}`);
  return answer.attempts;
};

afterEach(() => vi.unstubAllGlobals());

describe('the numbers of the attempts', () => {
  it.each([
    ['more left than the limit', { limit: 3, left: 4 }],
    ['a negative rest', { limit: 3, left: -1 }],
    ['a negative limit', { limit: -3, left: -4 }],
    ['a part of a rest', { limit: 3, left: 1.5 }],
    ['a part of a limit', { limit: 3.5, left: 1 }],
    ['NaN, which JSON writes as null', { limit: 3, left: NaN }],
    ['Infinity, which JSON writes as null', { limit: Infinity, left: 1 }],
    ['a string', { limit: '3', left: '1' }],
    ['no rest', { limit: 3 }],
    ['no limit', { left: 1 }],
    ['null', null],
    ['not an object', 7],
  ])('are dropped with %s, and the rest of the answer stays', async (_, attempts) => {
    expect(await attemptsOf(attempts)).toBeNull();
  });

  it.each([
    { limit: 3, left: 0 },
    { limit: 3, left: 3 },
    { limit: 0, left: 0 },
  ])('are kept as %j', async (attempts) => {
    expect(await attemptsOf(attempts)).toEqual(attempts);
  });

  it('are dropped when a number is past what a number can hold', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"enabled":true,"draft":null,"attempts":{"limit":1e999,"left":1}}')
      )
    );
    expect(await fetchInfo()).toMatchObject({ enabled: true, attempts: null });
  });
});

const BAD_DRAFTS: [string, object][] = [
  ['the address of another token', { imageUrl: personalPicturePath(OTHER) }],
  ['an address on another host', { imageUrl: `https://x.test${personalPicturePath(TOKEN)}` }],
  ['something after the token', { imageUrl: `${personalPicturePath(TOKEN)}?v=2` }],
  ['the address in another case', { imageUrl: personalPicturePath(TOKEN.toUpperCase()) }],
  ['an empty token', { token: '', imageUrl: personalPicturePath('') }],
  ['a short token', { token: 'abc', imageUrl: personalPicturePath('abc') }],
  ['a long token', { token: `${TOKEN}a`, imageUrl: personalPicturePath(`${TOKEN}a`) }],
  [
    'a token with a sign the server never writes',
    { token: `${TOKEN.slice(1)}/`, imageUrl: personalPicturePath(`${TOKEN.slice(1)}/`) },
  ],
  ['an expiry that is no date', { expiresAt: 'soon' }],
  ['an empty expiry', { expiresAt: '' }],
  ['an expiry not as the server writes it', { expiresAt: '2027-01-02' }],
];

describe('a draft', () => {
  it.each(BAD_DRAFTS)('with %s makes the read unreadable', async (_, over) => {
    expect(await read(info({ draft: draft(over) }))).toBeNull();
  });
  it.each(BAD_DRAFTS)(
    'with %s leaves a press and a question without an answer',
    async (_, over) => {
      answers({ outcome: 'stored', picture: { state: 'draft', draft: draft(over) } });
      expect(await sendPress(press)).toEqual({ kind: 'lost' });
      expect(await askOutcome(press)).toEqual({ kind: 'lost' });
    }
  );

  it.each([
    ['by a name', {}],
    ['from a photo', { source: 'photo', name: '' }],
    ['that the clock of the browser calls expired', { expiresAt: '2020-01-01T00:00:00.000Z' }],
  ])('made %s is read as it came', async (_, over) => {
    expect(await read(info({ draft: draft(over) }))).toMatchObject({ draft: draft(over) });
    answers({ outcome: 'stored', picture: { state: 'draft', draft: draft(over) } });
    expect(await sendPress(press)).toEqual({ kind: 'stored', state: 'draft', draft: draft(over) });
  });
});

describe('the reason of a used up month', () => {
  it.each(['ai_month_used_up', 'personal_share_used_up', 'personal_attempts_used_up'])(
    'is kept as %s',
    async (code) => {
      const usedUp = { code, until: '2027-02-01T00:00:00.000Z' };
      expect(await read(info({ usedUp }))).toMatchObject({ usedUp });
    }
  );
  // A name of every object is not a reason: the screen looks the code up in a table of texts.
  it.each(['toString', 'constructor', 'ai_busy', ''])('is dropped as "%s"', async (code) => {
    expect(await read(info({ usedUp: { code, until: '' } }))).toMatchObject({ usedUp: null });
  });
});

const card = productCard('c1', 'Манго', 'Mango');
const BAD_CARDS: [string, unknown][] = [
  ['nothing', null],
  ['a text', 'Mango'],
  ['no id', { ...card, id: undefined }],
  ['a name that is no text', { ...card, name: {} }],
  ['an English name that is no text', { ...card, nameEn: 1 }],
  ['no category', { ...card, category: undefined }],
  ['a picture that is no address', { ...card, imageUrl: {} }],
  ['a found variant without an id', { ...card, matchedVariant: { name: 'x', nameEn: 'x' } }],
];

describe('the cards of a refusal', () => {
  const refused = async (code: string, cards: unknown) => {
    answers({ code, error: 'x', cards }, 409);
    const pressed = await sendPress(press);
    const saved = await sendSave({ token: TOKEN, name: 'Mango', categoryId: 'fruit' });
    return [pressed, saved];
  };

  it.each(BAD_CARDS)('are not shown when one is %s; the refusal stays', async (_, bad) => {
    const [pressed, saved] = await refused('personal_exact_card', [card, bad]);
    for (const answer of [pressed, saved]) {
      expect(answer).toMatchObject({
        kind: 'refused',
        problem: { code: 'personal_exact_card', cards: [] },
      });
    }
  });

  it('are kept as the server sends them', async () => {
    const [pressed, saved] = await refused('personal_exact_card', [card]);
    expect(pressed).toMatchObject({ problem: { cards: [card] } });
    expect(saved).toMatchObject({ problem: { cards: [card] } });
  });
});

describe('a saved product', () => {
  const saved = (product: object) => {
    answers({ product });
    return sendSave({ token: TOKEN, name: 'Mango', categoryId: 'fruit' });
  };
  it.each([
    ['an empty id', { id: '', name: 'Mango' }],
    ['an English name that is no text', { id: 'p', name: 'Mango', nameEn: {} }],
    ['a Spanish name that is no text', { id: 'p', name: 'Mango', nameEs: 1 }],
  ])('with %s is not understood', async (_, product) => {
    expect(await saved(product)).toEqual({ kind: 'lost' });
  });
  it('is read with and without its other names', async () => {
    for (const product of [
      { id: 'p', name: 'Манго' },
      { id: 'p', name: 'Манго', nameEn: 'Mango', nameEs: null },
    ]) {
      expect(await saved(product)).toEqual({ kind: 'saved', product });
    }
  });
});
