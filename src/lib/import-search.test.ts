import { describe, expect, it } from 'vitest';
import { parseImportLine } from '@/lib/import-lines';
import { partsBeside, searchNames, type Search } from '@/lib/import-search';
import { exactOnly } from '@/lib/product-choice';
import { productWords, sameWordSet } from '@/lib/product-words';
import { productCard } from '@/test/product-cards';

// AC-12 of AGE-2096 without a database: the catalogue answers only for the same set of words, which is
// what the search calls exact. The whole path is in import-kept.integration.test.ts.

const catalog = (...names: string[]): Search => {
  const cards = names.map((name) => productCard(name, name, name));
  return async (terms) =>
    terms.map((term) =>
      cards.filter(({ name }) => sameWordSet(productWords(term), productWords(name)))
    );
};
const exact = async (search: Search, text: string) => {
  const [{ cards }] = await searchNames(search, [{ part: parseImportLine(text) }]);
  return exactOnly(cards).map(({ name }) => name);
};

describe('the cards of a line with a number', () => {
  const numbered = ['7 Up', '7 Up Zero', 'Diet 7 Up', '7 Days', 'Formula 1', 'Omega 3 6 9'];

  it.each(numbered)(
    'finds "%s" by its whole name before the name without the number',
    async (name) => {
      const plain = name.replace(/\s*\d+\s*/g, ' ').trim();
      const search = catalog(name, plain, 'Milk');
      for (const text of [name, `${name} 500 ml`, `500 ml ${name}`, `${name} 2`, `${name} (2 l)`]) {
        expect([text, await exact(search, text)]).toEqual([text, [name]]);
      }
    }
  );

  it.each([
    ['2 eggs', 'Eggs'],
    ['Eggs 2–3', 'Eggs'],
    ['1 1/2 cups of flour', 'Flour'],
    ['2 x 500 ml milk', 'Milk'],
  ])('finds "%s" without the number when no name has it', async (text, name) => {
    expect(await exact(catalog(name), text)).toEqual([name]);
  });

  it.each([
    ['2 молока', 'Молоко'],
    ['Молока 2 л', 'Молоко'],
    ['2 bottle brushes', 'Bottle brush'],
    ['2 kg of soaps', 'Soap'],
  ])('offers first for "%s" the card whose name is most fully in it', async (text, name) => {
    const names = [
      'Заменитель молока для котят',
      'Молоко',
      'Body brush',
      'Bottle brush',
      'Soap dish',
    ];
    const cards = [...names, 'Soap'].map((one) => ({
      ...productCard(one, one, one),
      match: one === 'Молоко' ? ('fuzzy' as const) : ('words' as const),
    }));
    const [found] = await searchNames(
      async (terms) => terms.map(() => cards),
      [{ part: parseImportLine(text) }]
    );
    expect(found.cards[0].name).toBe(name);
    expect(found.cards).toHaveLength(cards.length);
  });

  it.each(numbered)('milk beside "%s" does not hide it', async (name) => {
    const search = catalog('Milk', name);
    for (const sign of [';', ',']) {
      const line = parseImportLine(`Milk 2 l${sign} ${name} 500 ml`);
      const [{ cards }] = await searchNames(search, [{ part: line }]);
      const parts = partsBeside(line, cards);
      const found = await searchNames(
        search,
        parts.map((part) => ({ part }))
      );
      expect(found.map((one) => exactOnly(one.cards).map((card) => card.name))).toEqual([
        ['Milk'],
        [name],
      ]);
    }
  });
});
