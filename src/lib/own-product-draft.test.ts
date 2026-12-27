import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  eraseDraft,
  eraseDraftOfOthers,
  isRevoked,
  keepDraft,
  newFormInstance,
  readDraft,
  revokeDrafts,
} from '@/lib/own-product-draft';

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
  const form = () => newFormInstance();

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('is read back as it was kept', () => {
    const instance = form();
    keepDraft(draft, instance);
    expect(readDraft()).toEqual({ ...draft, instance: instance.id });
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
    const instance = form();
    expect(() => keepDraft(draft, instance)).not.toThrow();
    expect(() => eraseDraft({ ...draft, instance })).not.toThrow();
    expect(() => eraseDraftOfOthers('u2')).not.toThrow();
    expect(() => revokeDrafts()).not.toThrow();
    expect(readDraft()).toBeNull();
  });

  it('is erased only by the form that wrote it, of its account and product', () => {
    const [mine, other] = [form(), form()];
    keepDraft(draft, mine);
    eraseDraft({ ...draft, instance: other });
    eraseDraft({ ...draft, accountId: 'u2', instance: mine });
    eraseDraft({ ...draft, productId: 'p2', instance: mine });
    expect(readDraft()).not.toBeNull();
    eraseDraft({ ...draft, instance: mine });
    expect(readDraft()).toBeNull();
  });

  it('is not written over by a form of another account', () => {
    keepDraft(draft, form());
    keepDraft({ ...draft, accountId: 'u2', name: 'x' }, form());
    expect(readDraft()).toMatchObject({ accountId: 'u1', name: draft.name });
    eraseDraftOfOthers('u1');
    expect(readDraft()).not.toBeNull();
    eraseDraftOfOthers('u2');
    expect(readDraft()).toBeNull();
  });

  it('is gone after a sign-out, and no earlier form writes it again', () => {
    const before = form();
    keepDraft(draft, before);
    revokeDrafts();
    expect(isRevoked(before)).toBe(true);
    keepDraft(draft, before);
    expect(readDraft()).toBeNull();
    keepDraft(draft, form());
    expect(readDraft()).not.toBeNull();
  });
});
