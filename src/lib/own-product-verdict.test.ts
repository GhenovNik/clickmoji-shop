// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcile } from '@/lib/own-product';
import { editOwnProduct, readOwnProducts } from '@/lib/own-product-client';

// AGE-2090, B3: the four answers that the second review found accepted. Only the public behaviour of
// the client is used, so that the file also runs against the code that was reviewed.

const BEFORE = '2026-12-01T10:00:00.000Z';
const AFTER = '2026-12-02T10:00:00.000Z';
const category = { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta' };
const product = {
  id: 'p1',
  name: 'Кефир',
  nameEn: 'Кефир',
  nameEs: null,
  categoryId: 'fruit',
  category,
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: false,
  hasPicture: false,
  updatedAt: AFTER,
};
const card = {
  id: 'c1',
  name: 'Кефир',
  nameEn: 'Kefir',
  nameEs: null,
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: false,
  category: { ...category, emoji: '', isCustom: false, imageUrl: null },
  variants: [],
  match: 'exact',
  matchedVariant: null,
};

const answering = (body: unknown, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status }))
  );
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the four examples of the review', () => {
  it('1: a list with a category name that cannot be shown is not read', async () => {
    answering({
      accountId: 'me',
      products: [{ ...product, category: { ...category, nameEs: 7 } }],
    });
    expect(await readOwnProducts()).toEqual({ status: 'unknown' });
  });

  it('2: «the picture is removed» beside a picture address is no success', async () => {
    answering({ accountId: 'me', product: { ...product, imageUrl: 'https://x.test/a.png' } });
    const answer = await editOwnProduct('me', 'p1', { removeImage: true, updatedAt: BEFORE });
    expect(answer).toEqual({ kind: 'reconcile' });
  });

  it('3: a card with a name that cannot be shown is no choice', async () => {
    answering(
      {
        code: 'PRODUCT_CHOICE_REQUIRED',
        error: 'x',
        accountId: 'me',
        productId: 'p1',
        cards: [{ ...card, nameEs: 7 }],
        canReject: false,
      },
      409
    );
    const answer = await editOwnProduct('me', 'p1', { name: 'Кефир', updatedAt: BEFORE });
    expect(answer).toEqual({ kind: 'reconcile' });
  });

  it('4: a read of a version before the sent one is no conflict', () => {
    const read = {
      status: 'read' as const,
      accountId: 'me',
      products: [{ ...product, updatedAt: BEFORE }],
    };
    const sent = { change: { name: 'Чай' }, updatedAt: AFTER };
    expect(reconcile(read, 'me', 'p1', sent).kind).toBe('unknown');
  });
});
