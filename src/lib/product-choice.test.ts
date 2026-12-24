import { describe, expect, it } from 'vitest';
import type { CardMatch, ProductCard } from './product-card';
import { decide, mergeCards, type Confirmation, type ProductDraft } from './product-choice';

const card = (id: string, match: CardMatch, variantId?: string): ProductCard => {
  const shown = { name: id, nameEn: id, imageUrl: null, imageTextLocale: null };
  return {
    ...shown,
    id,
    localizedImages: null,
    isCustom: false,
    category: { id: 'c', name: 'К', nameEn: 'C', emoji: '🧺', isCustom: false, imageUrl: null },
    variants: [],
    match,
    matchedVariant: variantId ? { ...shown, id: variantId, localizedImages: null } : null,
  };
};
const draft: ProductDraft = { nameRu: 'Манго', nameEn: 'Mango', categoryId: 'fruit' };
const yes = (over: Partial<Confirmation> = {}): Confirmation => ({
  name: 'манго',
  rejected: [],
  ...over,
});
const ids = (cards: ProductCard[]) => cards.map(({ id }) => id);

describe('decide: the FR-6 table', () => {
  it('2: uses the only exact card, whatever else was found, confirmed or drafted', () => {
    const exact = card('a', 'exact');
    expect(
      decide({
        name: 'манго',
        cards: [exact, card('b', 'words')],
        draft,
        draftCards: [[card('c', 'exact')], [card('c', 'exact')]],
        confirmation: yes({ draft, rejected: ['a', 'b', 'c'] }),
      })
    ).toEqual({ action: 'use', card: exact });
  });

  it('2: does not use the card of the whole line for one product of a divided line', () => {
    const whole = [card('a', 'exact'), card('b', 'words')];
    const line = { name: 'манго', cards: whole, divided: true };
    // Without a draft it is offered; a confirmed draft is created without a question about it.
    expect(decide(line)).toEqual({ action: 'choose', reason: 'exact', cards: [whole[0]] });
    const drafted = { ...line, draft, draftCards: [[], []] as [ProductCard[], ProductCard[]] };
    expect(decide(drafted)).toEqual({ action: 'confirm' });
    const confirmation = yes({ draft });
    expect(decide({ ...drafted, confirmation })).toEqual({ action: 'create', draft });
    // What is like the draft itself is still asked about.
    const [same, like] = [card('c', 'exact'), card('d', 'words')];
    expect(decide({ ...drafted, confirmation, draftCards: [[same], [same]] })).toEqual({
      action: 'choose',
      reason: 'exact',
      cards: [same],
    });
    expect(decide({ ...drafted, confirmation, draftCards: [[like], []] })).toEqual({
      action: 'choose',
      reason: 'similar',
      cards: [like],
    });
  });

  it('2: uses the cards of a composite line only when every part has exactly one', () => {
    const [milk, bread] = [card('milk', 'exact'), card('bread', 'exact')];
    const line = { name: 'молоко, хлеб', cards: [] };
    expect(decide({ ...line, parts: [[milk, card('x', 'words')], [bread]] })).toEqual({
      action: 'useParts',
      cards: [milk, bread],
    });
    for (const other of [[], [card('y', 'words')], [card('z', 'fuzzy')], [bread, milk]]) {
      expect(decide({ ...line, parts: [[milk], other] })).toEqual({ action: 'split' });
    }
  });

  it('3: several exact cards are a choice among them; a rejection does not count', () => {
    const decision = decide({
      name: 'манго',
      cards: [card('a', 'exact'), card('b', 'exact'), card('c', 'fuzzy')],
      confirmation: yes({ rejected: ['a', 'b', 'c'] }),
    });
    expect(decision).toMatchObject({ action: 'choose', reason: 'exact' });
    expect(ids((decision as { cards: ProductCard[] }).cards)).toEqual(['a', 'b']);
  });

  it('4: a draft with only one exact name is a similar choice, not an exact one', () => {
    const decision = decide({
      name: 'плод',
      cards: [],
      draft,
      draftCards: [[card('a', 'exact'), card('b', 'fuzzy')], []],
      confirmation: yes({ name: 'плод', draft, rejected: [] }),
    });
    expect(decision).toMatchObject({ action: 'choose', reason: 'similar' });
    expect(ids((decision as { cards: ProductCard[] }).cards)).toEqual(['a', 'b']);
  });

  it('4: a draft whose both names exact-match the same card is a non-rejectable choice', () => {
    const decision = decide({
      name: 'плод',
      cards: [],
      draft,
      draftCards: [[card('a', 'exact'), card('b', 'fuzzy')], [card('a', 'exact')]],
      confirmation: yes({ name: 'плод', draft, rejected: ['a', 'b'] }),
    });
    expect(decision).toMatchObject({ action: 'choose', reason: 'exact' });
    expect(ids((decision as { cards: ProductCard[] }).cards)).toEqual(['a']);
  });

  it('4: a draft matching different cards or different variants gives similar choices', () => {
    const twoProducts = decide({
      name: 'плод',
      cards: [],
      draft,
      draftCards: [[card('a', 'exact')], [card('b', 'exact')]],
    });
    expect(twoProducts).toMatchObject({ action: 'choose', reason: 'similar' });
    expect(ids((twoProducts as { cards: ProductCard[] }).cards)).toEqual(['a', 'b']);

    const twoVariants = decide({
      name: 'плод',
      cards: [],
      draft,
      draftCards: [[card('apple', 'exact', 'v1')], [card('apple', 'exact', 'v2')]],
    });
    expect(twoVariants).toMatchObject({ action: 'choose', reason: 'similar' });
    expect(
      (twoVariants as { cards: ProductCard[] }).cards.map((item) => item.matchedVariant?.id)
    ).toEqual(['v1', 'v2']);

    const productAndVariant = decide({
      name: 'плод',
      cards: [],
      draft,
      draftCards: [[card('apple', 'exact')], [card('apple', 'exact', 'v1')]],
    });
    expect(productAndVariant).toMatchObject({ action: 'choose', reason: 'similar' });

    const sameVariant = decide({
      name: 'плод',
      cards: [],
      draft,
      draftCards: [[card('apple', 'exact', 'v1')], [card('apple', 'exact', 'v1')]],
      confirmation: yes({ name: 'плод', draft, rejected: ['v1'] }),
    });
    expect(sameVariant).toMatchObject({ action: 'choose', reason: 'exact' });
    expect(
      (sameVariant as { cards: ProductCard[] }).cards.map((item) => item.matchedVariant?.id)
    ).toEqual(['v1']);
  });

  it('5: shows every current card, the new ones first', () => {
    const decision = decide({
      name: 'манго',
      cards: [card('old', 'words'), card('new', 'fuzzy')],
      confirmation: yes({ rejected: ['old'] }),
    });
    expect(decision).toMatchObject({ action: 'choose', reason: 'similar' });
    expect(ids((decision as { cards: ProductCard[] }).cards)).toEqual(['new', 'old']);
  });

  it('5: an empty rejection does not cover a card that appeared meanwhile', () => {
    expect(
      decide({ name: 'манго', cards: [card('a', 'fuzzy')], confirmation: yes() })
    ).toMatchObject({ action: 'choose', reason: 'similar' });
  });

  it('5: rejecting a product does not reject its variant', () => {
    expect(
      decide({
        name: 'манго',
        cards: [card('a', 'words', 'variant')],
        confirmation: yes({ rejected: ['a'] }),
      })
    ).toMatchObject({ action: 'choose' });
  });

  it('6 and 7: without a draft only the confirmation differs', () => {
    expect(decide({ name: 'манго', cards: [] })).toEqual({ action: 'analyze', confirmed: false });
    expect(decide({ name: 'МАНГО!', cards: [], confirmation: yes() })).toEqual({
      action: 'analyze',
      confirmed: true,
    });
    expect(
      decide({
        name: 'манго',
        cards: [card('a', 'words')],
        confirmation: yes({ rejected: ['a', 'gone'] }),
      })
    ).toEqual({ action: 'analyze', confirmed: true });
  });

  it.each([
    ['no confirmation', undefined],
    ['a confirmation of the former name', yes({ name: 'груша', draft })],
    ['a confirmation given before the draft was shown', yes()],
    ['a confirmation of another draft', yes({ draft: { ...draft, nameEn: 'Pear' } })],
    ['a confirmation of another category', yes({ draft: { ...draft, categoryId: 'tea' } })],
  ])('8: a draft with %s waits', (_name, confirmation) => {
    expect(decide({ name: 'манго', cards: [], draft, confirmation })).toEqual({
      action: 'confirm',
    });
  });

  it('9: creates from the draft the person confirmed', () => {
    expect(
      decide({
        name: 'манго',
        cards: [card('a', 'fuzzy')],
        draft,
        draftCards: [[card('b', 'words')], []],
        confirmation: yes({ draft, rejected: ['a', 'b'] }),
      })
    ).toEqual({ action: 'create', draft });
  });

  it('keeps the better class of a card found by two names', () => {
    expect(mergeCards([card('a', 'fuzzy')], [card('a', 'exact'), card('b', 'words')])).toEqual([
      card('a', 'exact'),
      card('b', 'words'),
    ]);
  });
});
