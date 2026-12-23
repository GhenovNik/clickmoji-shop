import { describe, expect, it } from 'vitest';
import { PRODUCT_WORD_GROUPS } from './product-synonyms';
import {
  FOLDED_LETTERS,
  FOLDED_TO,
  nameKey,
  productWords,
  sameWordSet,
  wordKey,
  wordMatcher,
} from './product-words';

describe('product words', () => {
  it('ignores case, yo, punctuation and Spanish marks, but keeps ñ and й', () => {
    expect(productWords('Свёкла, «Limón»')).toEqual(['свекла', 'limon']);
    expect(productWords('Piña')).toEqual(['piña']);
    expect(wordKey('piña')).not.toBe(wordKey('pina'));
    expect(productWords('Чай')).toEqual(['чай']);
    expect([...FOLDED_LETTERS]).toHaveLength([...FOLDED_TO].length);
  });

  it('puts every dictionary word into one group only', () => {
    const words = PRODUCT_WORD_GROUPS.flatMap((group) => [...new Set(productWords(group))]);
    expect(words.filter((word, index) => words.indexOf(word) !== index)).toEqual([]);
  });

  it('reads the words of a group as one word', () => {
    expect(sameWordSet(['manzana'], ['яблоко'])).toBe(true);
    expect(sameWordSet(['яблоко', 'фуджи'], ['fuji', 'apple'])).toBe(false);
    expect(sameWordSet([], [])).toBe(false);
  });

  it('finds a card word by its beginning and by the beginning of a synonym', () => {
    expect(wordMatcher('яб')('яблоко')).toBe(true);
    expect(wordMatcher('manz')('яблоко')).toBe(true);
    expect(wordMatcher('ma')('яблоко')).toBe(false);
    expect(wordMatcher('блоко')('яблоко')).toBe(false);
  });

  it('compares confirmed names by their words', () => {
    expect(nameKey(' Мёд  ЛИПОВЫЙ! ')).toBe(nameKey('мед липовый'));
    expect(nameKey('Молоко 2')).not.toBe(nameKey('Молоко 3'));
    expect(nameKey('🍎')).not.toBe(nameKey('🍐'));
  });

  it.each([
    ['patata', 'papa'],
    ['melocotón', 'durazno'],
    ['albaricoque', 'chabacano'],
    ['guisantes', 'chícharos'],
    ['setas', 'hongos'],
    ['remolacha', 'betabel'],
    ['calabacín', 'calabacita'],
    ['gambas', 'camarones'],
    ['zumo', 'jugo'],
    ['tirita', 'curita'],
    ['bombilla', 'foco'],
    ['sésamo', 'ajonjolí'],
    ['champán', 'champaña'],
    ['batatas', 'camotes'],
    ['puerros', 'poros'],
  ])('reads %s of Spain and %s of Latin America as one word', (spain, america) => {
    expect(sameWordSet(productWords(spain), productWords(america))).toBe(true);
  });

  it.each([
    ['nata', 'сливки'],
    ['lima', 'lime'],
    ['tortitas', 'pancakes'],
    ['salchicha', 'sausage'],
    ['caramelos', 'candy'],
    ['goma', 'hule'],
    ['frutos', 'nueces'],
    ['pomelo', 'toronja'],
    ['pampelmusa', 'pomelo'],
    ['requesón', 'творог'],
    ['limón', 'lemon'],
    ['pastel', 'pay'],
    ['pastel', 'tarta'],
    ['lejía', 'blanqueador'],
    ['cubo', 'cubeta'],
    ['piruleta', 'paleta'],
    ['moras', 'zarzamoras'],
    ['magdalena', 'cupcake'],
    ['filete', 'bistec'],
    ['compresas', 'sanitarias'],
    ['bebida', 'leche'],
    ['muesli', 'granola'],
    ['orejones', 'chabacanos'],
    ['lubina', 'róbalo'],
  ])('finds %s by %s and back, but never takes one for the other', (one, other) => {
    const [left] = productWords(one);
    const [right] = productWords(other);
    expect(sameWordSet([left], [right])).toBe(false);
    expect(wordMatcher(left)(right)).toBe(true);
    expect(wordMatcher(right)(left)).toBe(true);
  });

  it('surfaces related words as words hints without ever making them exact', () => {
    const pairs: Array<[string, string]> = [
      ['кориандр', 'кинза'],
      ['coriander', 'cilantro'],
      ['соус', 'сальса'],
      ['соусы', 'сальса'],
      ['sauce', 'salsa'],
      ['шампиньоны', 'грибы'],
      ['шампиньон', 'грибы'],
      ['champiñón', 'mushrooms'],
      ['горошек', 'горох'],
      ['горошек', 'peas'],
    ];
    for (const [typed, card] of pairs) {
      const left = productWords(typed);
      const right = productWords(card);
      expect(sameWordSet(left, right)).toBe(false);
      expect(wordMatcher(left[0])(right[0])).toBe(true);
    }

    // True synonyms stay exact.
    expect(sameWordSet(productWords('кинза'), productWords('cilantro'))).toBe(true);
    expect(sameWordSet(productWords('Томаты'), productWords('Помидор'))).toBe(true);
    expect(sameWordSet(productWords('manzana'), productWords('Яблоко'))).toBe(true);
  });
});
