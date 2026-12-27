// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireUser } from '@/lib/auth-guards';
import { deleteOwnProduct, editOwnProduct, readOwnProducts } from '@/lib/own-product-client';
import { prisma } from '@/lib/prisma';
import { DELETE, PATCH } from './[productId]/route';
import { GET } from './route';

// B3 of AGE-2090, the other side: what the code of the server itself answers passes the schema of the
// screen. Only the database is replaced; products.integration.test.ts does the same on PostgreSQL.

vi.mock('@/lib/prisma', () => ({
  prisma: {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    product: { findFirst: vi.fn(), findMany: vi.fn() },
    user: { count: vi.fn() },
  },
}));
vi.mock('@/lib/auth-guards', () => ({ requireUser: vi.fn() }));

const VERSION = '2026-12-01T10:00:00.000Z';
const category = { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta' };
const row = (values: object = {}) => ({
  id: 'p1',
  name: 'Кефир',
  nameEn: 'Кефир',
  nameEs: null,
  categoryId: 'fruit',
  category,
  imageUrl: null,
  imageUrlEn: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: false,
  updatedAt: new Date(VERSION),
  personalEmoji: null,
  ...values,
});
const ROWS: [string, object, boolean][] = [
  ['without a picture', {}, false],
  ['with only the hidden former picture', { imageUrlEn: 'https://x.test/en.png' }, true],
  [
    'with a personal picture',
    { imageUrl: '/api/personal-emoji/token', isCustom: true, personalEmoji: { productId: 'p1' } },
    true,
  ],
  ['with a personal picture behind empty fields', { personalEmoji: { productId: 'p1' } }, true],
  ['without a Spanish name', { nameEs: null }, false],
  ['of a category without a Spanish name', { category: { ...category, nameEs: null } }, false],
];

const routes = (url: string, init?: RequestInit) => {
  const request = new Request(`http://localhost${url}`, init);
  const productId = url.split('/')[4];
  if (!productId) return GET(request);
  const context = { params: Promise.resolve({ productId }) };
  return (init?.method === 'DELETE' ? DELETE : PATCH)(request, context);
};

beforeEach(() => {
  vi.mocked(requireUser).mockResolvedValue({
    session: { user: { id: 'anna', isGuest: false } },
  } as never);
  vi.stubGlobal('fetch', vi.fn(routes));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const stored = (values: object) => {
  vi.mocked(prisma.product.findMany).mockResolvedValue([row(values)] as never);
  vi.mocked(prisma.product.findFirst).mockResolvedValue(row(values) as never);
};

describe.each(ROWS)('a product %s', (_title, values, hasPicture) => {
  it('is read, and answered to a change that writes nothing and to a former version', async () => {
    stored(values);
    expect(await readOwnProducts()).toMatchObject({
      status: 'read',
      accountId: 'anna',
      products: [{ id: 'p1', hasPicture }],
    });
    const same = { categoryId: 'fruit', updatedAt: VERSION };
    expect(await editOwnProduct('anna', 'p1', same)).toMatchObject({ kind: 'done' });
    const former = { categoryId: 'home', updatedAt: '2026-11-01T10:00:00.000Z' };
    expect(await editOwnProduct('anna', 'p1', former)).toMatchObject({ kind: 'changed' });
  });
});

describe('the cards of a name that is taken', () => {
  const card = (values: object = {}) => ({
    id: 'c1',
    name: 'Квас',
    nameEn: 'Kvass',
    nameEs: null,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    isCustom: false,
    category: { ...category, emoji: '🍎', isCustom: false, imageUrl: null },
    variants: [],
    ...values,
  });
  const variant = {
    id: 'v1',
    name: 'Квас',
    nameEn: 'Kvass',
    nameEs: null,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    createdById: 'anna',
    createdAt: new Date(VERSION),
  };
  const found = (productName: string, variantId: string | null) => ({
    term: 0,
    productId: 'c1',
    variantId,
    name: 'Квас',
    nameEn: 'Kvass',
    nameEs: null,
    primaryName: 'Квас',
    productName,
    productNameEn: productName,
    productNameEs: null,
    named: true,
    sim_score: 1,
    match_priority: 1,
  });

  it.each([
    ['of a product itself', found('Квас', null), card(), null],
    [
      'of its variant',
      found('Напиток', 'v1'),
      card({ name: 'Напиток', nameEn: 'Drink', variants: [variant] }),
      { id: 'v1', isOwn: true },
    ],
  ])('pass, the card %s', async (_title, candidate, product, matchedVariant) => {
    vi.mocked(prisma.product.findFirst).mockResolvedValue(row() as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([candidate] as never);
    vi.mocked(prisma.product.findMany).mockResolvedValue([product] as never);
    const answer = await editOwnProduct('anna', 'p1', { name: 'Квас', updatedAt: VERSION });
    expect(answer).toMatchObject({ kind: 'choice', cards: [{ id: 'c1' }] });
    expect(answer.kind === 'choice' && answer.cards[0].matchedVariant).toEqual(
      matchedVariant && expect.objectContaining(matchedVariant)
    );
  });
});

// FR-16: the screen reads the kind of the cards and takes the found variant from its card. Here the
// code of the server is held to both: `canReject` agrees with the kind, the variant is of its card.
describe('the kind of the cards of a changed name', () => {
  const card = (id: string, name: string, variants: object[] = []) => ({
    id,
    name,
    nameEn: name,
    nameEs: null,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    isCustom: false,
    category: { ...category, emoji: '🍎', isCustom: false, imageUrl: null },
    variants,
  });
  const variant = (id: string, name: string) => ({
    id,
    name,
    nameEn: name,
    nameEs: null,
    imageUrl: null,
    imageTextLocale: null,
    localizedImages: null,
    createdById: 'anna',
    createdAt: new Date(VERSION),
  });
  const found = (productId: string, name: string, variantId: string | null = null) => ({
    term: 0,
    productId,
    variantId,
    name,
    nameEn: name,
    nameEs: null,
    primaryName: name,
    productName: variantId ? 'Напиток' : name,
    productNameEn: variantId ? 'Drink' : name,
    productNameEs: null,
    named: true,
    worded: false,
    sim_score: 0.6,
    match_priority: 7,
  });
  const answer = async (candidates: object[], products: object[]) => {
    vi.mocked(prisma.product.findFirst).mockResolvedValue(row() as never);
    vi.mocked(prisma.$queryRaw).mockResolvedValue(candidates as never);
    vi.mocked(prisma.product.findMany).mockResolvedValue(products as never);
    const response = await routes('/api/account/products/p1', {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Квас', updatedAt: VERSION }),
    });
    expect(response.status).toBe(409);
    return response.json();
  };

  it.each([
    ['one card of the name', [found('c1', 'Квас')], [card('c1', 'Квас')], false],
    [
      'several cards of the name',
      [found('c1', 'Квас'), found('c2', 'Квас')],
      [card('c1', 'Квас'), card('c2', 'Квас')],
      false,
    ],
    [
      'similar cards',
      [found('c1', 'Квасок'), found('c2', 'Квасной напиток')],
      [card('c1', 'Квасок'), card('c2', 'Квасной напиток')],
      true,
    ],
  ])('%s: canReject is as the kind says', async (_title, candidates, products, canReject) => {
    const { cards, ...body } = await answer(candidates, products);
    expect(body.canReject).toBe(canReject);
    expect(cards.length).toBe(products.length);
    expect(new Set(cards.map((one: { match: string }) => one.match === 'exact'))).toEqual(
      new Set([!canReject])
    );
  });

  it.each([
    ['of the name', 'Квас'],
    ['similar', 'Квасок'],
  ])('a found variant %s is a row of its own card', async (_title, name) => {
    const { cards } = await answer(
      [found('c1', name, 'v2')],
      [card('c1', 'Напиток', [variant('v1', 'Морс'), variant('v2', name)])]
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].matchedVariant.id).toBe('v2');
    expect(cards[0].variants).toContainEqual(cards[0].matchedVariant);
  });
});

describe('a deletion', () => {
  it('is confirmed', async () => {
    vi.mocked(prisma.$transaction).mockResolvedValue('deleted' as never);
    expect(await deleteOwnProduct('anna', 'p1')).toEqual({ kind: 'done', product: null });
  });
});
