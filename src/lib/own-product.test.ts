// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { reconcile, type OwnProduct, type OwnProductsRead } from '@/lib/own-product';

// AC-13 of AGE-2090: every cell of the table of FR-16. A write whose answer was lost has either
// passed or not; the list tells which.

const BEFORE = '2026-12-01T10:00:00.000Z';
const AFTER = '2026-12-02T10:00:00.000Z';
const stored = (values: Partial<OwnProduct> = {}): OwnProduct => ({
  id: 'p1',
  name: 'Комб',
  nameEn: 'Комб',
  nameEs: null,
  categoryId: 'fruit',
  category: { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: null },
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: true,
  hasPicture: true,
  updatedAt: BEFORE,
  ...values,
});
const read = (products: OwnProduct[], accountId = 'me'): OwnProductsRead => ({
  status: 'read',
  accountId,
  products,
});

const SENT = {
  name: { change: { name: 'Чай' }, updatedAt: BEFORE },
  category: { change: { categoryId: 'home' }, updatedAt: BEFORE },
  picture: { change: { removeImage: true as const }, updatedAt: BEFORE },
  deletion: null,
};
const WRITTEN = {
  name: stored({ name: 'Чай', nameEn: 'Чай', updatedAt: AFTER }),
  category: stored({ categoryId: 'home', updatedAt: AFTER }),
  picture: stored({ hasPicture: false, updatedAt: AFTER }),
};
const kinds = Object.keys(SENT) as (keyof typeof SENT)[];

describe('the table of FR-16', () => {
  it.each(kinds)('%s: a read that failed leaves the outcome unknown', (kind) => {
    expect(reconcile({ status: 'unknown' }, 'me', 'p1', SENT[kind])).toEqual({ kind: 'unknown' });
  });

  it.each(kinds)('%s: the list of another account announces no success', (kind) => {
    expect(reconcile(read([], 'them'), 'me', 'p1', SENT[kind])).toEqual({
      kind: 'other-account',
      accountId: 'them',
      products: [],
    });
  });

  it.each(kinds)('%s: no product in the list of the same account', (kind) => {
    expect(reconcile(read([]), 'me', 'p1', SENT[kind]).kind).toBe('gone');
  });

  it.each(['name', 'category', 'picture'] as const)('%s: the write has passed', (kind) => {
    expect(reconcile(read([WRITTEN[kind]]), 'me', 'p1', SENT[kind]).kind).toBe('saved');
  });

  it.each(kinds)('%s: the write has not passed, and nothing else has', (kind) => {
    expect(reconcile(read([stored()]), 'me', 'p1', SENT[kind]).kind).toBe('not-saved');
  });

  it.each(['name', 'category', 'picture'] as const)('%s: somebody else has changed it', (kind) => {
    const other = stored({ nameEn: 'Other', updatedAt: AFTER });
    expect(reconcile(read([other]), 'me', 'p1', SENT[kind])).toMatchObject({
      kind: 'conflict',
      product: other,
    });
  });

  it('keeps a deletion «not done» for a product of any version', () => {
    expect(reconcile(read([stored({ updatedAt: AFTER })]), 'me', 'p1', null).kind).toBe(
      'not-saved'
    );
  });

  it('takes a name for saved only when it is the name in every language', () => {
    const half = stored({ name: 'Чай', nameEn: 'Tea', updatedAt: AFTER });
    expect(reconcile(read([half]), 'me', 'p1', SENT.name).kind).toBe('conflict');
  });

  it('takes two fields for saved only together', () => {
    const sent = { change: { name: 'Чай', categoryId: 'home' }, updatedAt: BEFORE };
    expect(reconcile(read([WRITTEN.name]), 'me', 'p1', sent).kind).toBe('conflict');
  });
});
