import { describe, expect, it } from 'vitest';
import {
  bracketRanges,
  mergeNotes,
  normalizeProductName,
  quantityRanges,
  selectCatalogForPrompt,
} from '@/lib/product-name';

describe('normalizeProductName', () => {
  it('drops quantities, units, numbers, punctuation, case and ё', () => {
    expect(normalizeProductName('Молоко 2.5%')).toBe('молоко');
    expect(normalizeProductName('Сливки 33%')).toBe('сливки');
    expect(normalizeProductName('Ёлка 20 %')).toBe('елка');
    expect(normalizeProductName('Кефир 1 л')).toBe('кефир');
    expect(normalizeProductName('Сыр 2 шт.')).toBe('сыр');
    expect(normalizeProductName('Хлеб, белый!')).toBe('хлеб белый');
    expect(normalizeProductName('MILK 2.5%')).toBe('milk');
    expect(normalizeProductName('   ')).toBe('');
  });
});

describe('the pieces of a line', () => {
  const cut = (text: string, ranges: Array<{ start: number; end: number }>) =>
    ranges.map(({ start, end }) => text.slice(start, end));

  it('finds every quantity by its place, without the full stop behind it', () => {
    const text = 'Сыр 2 шт. и 2 шт, 1 ст. л.';
    const found = quantityRanges(text);
    expect(cut(text, found)).toEqual(['2 шт', '2 шт', '1 ст. л.']);
    expect(text.slice(found[0].start, found[0].stop)).toBe('2 шт.');
  });

  it.each([
    ['a (b) c [d]', ['(b)', '[d]']],
    ['a (b (c)) d', ['(b (c))']],
    ['a (b (c) d', ['(c)']],
    ['a) b (c', []],
  ])('finds the outermost closed brackets of "%s"', (text, brackets) => {
    expect(cut(text, bracketRanges(text))).toEqual(brackets);
  });

  it('merges notes without repeating one', () => {
    expect(mergeNotes('33%', undefined, ' 33% ', '2 шт')).toBe('33%, 2 шт');
    expect(mergeNotes(undefined, ' ')).toBeUndefined();
  });
});

describe('selectCatalogForPrompt', () => {
  const product = (id: string, name: string, nameEn: string) => ({ id, name, nameEn });

  it('passes a catalog of up to the limit through unchanged', () => {
    const catalog = [product('1', 'Молоко', 'Milk'), product('2', 'Хлеб', 'Bread')];

    expect(selectCatalogForPrompt(catalog, 'Молоко', 400)).toEqual(catalog);
  });

  it('keeps only products sharing a word with the text when there are more than 400', () => {
    const catalog = Array.from({ length: 401 }, (_, index) =>
      product(`p-${index}`, `Товар ${index}`, `Product ${index}`)
    );
    catalog.push(product('milk', 'Молоко', 'Milk'));

    const selected = selectCatalogForPrompt(catalog, 'Молоко 2.5%', 400);

    expect(catalog.length).toBeGreaterThan(400);
    expect(selected).toHaveLength(1);
    expect(selected[0].id).toBe('milk');
  });

  it('caps the filtered list at the limit, best overlap first', () => {
    const catalog = Array.from({ length: 450 }, (_, index) =>
      product(`bread-${index}`, 'Хлеб белый', `White bread ${index}`)
    );

    const selected = selectCatalogForPrompt(catalog, 'Хлеб', 400);

    expect(selected).toHaveLength(400);
    expect(selected.every((entry) => entry.name === 'Хлеб белый')).toBe(true);
  });
});
