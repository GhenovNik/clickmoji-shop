import { afterEach, describe, expect, it, vi } from 'vitest';
import { eraseDraft, keepDraft, readDraft } from '@/lib/own-product-draft';

// The draft of AGE-2090 (FR-13) lives in a store that a browser may refuse or hand back broken.
const KEY = 'clickmoji:own-product-draft';
const draft = {
  accountId: 'u1',
  productId: 'p1',
  name: 'Кефир',
  categoryId: 'dairy',
  base: { name: 'Кефр', categoryId: 'dairy', updatedAt: '2026-01-01T00:00:00.000Z' },
};

describe('the draft of an own product', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('is read back as it was kept', () => {
    keepDraft(draft);
    expect(readDraft()).toEqual(draft);
  });

  it.each(['{', 'null', '"text"', '{"accountId":"u1"}', JSON.stringify({ ...draft, name: 1 })])(
    'is no draft when the store holds %s',
    (stored) => {
      sessionStorage.setItem(KEY, stored);
      expect(readDraft()).toBeNull();
    }
  );

  it('stops nothing when the browser refuses the store', () => {
    const refuse = () => {
      throw new Error('refused');
    };
    for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(refuse);
    }
    expect(() => keepDraft(draft)).not.toThrow();
    expect(() => eraseDraft()).not.toThrow();
    expect(readDraft()).toBeNull();
  });
});
