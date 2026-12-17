// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { AGE_2039_CATEGORIES } from '../db-categories';
import {
  planSections,
  SectionDefinitionError,
  validateDefinitions,
  type CategoryRow,
} from './category-sections';

// The 19 sections of the verified catalog copy used for the AGE-2039 preview (highest order 19).
const CATALOG: CategoryRow[] = [
  ['Овощи', 'Vegetables', '🥬'],
  ['Фрукты', 'Fruits', '🍎'],
  ['Молочные продукты', 'Dairy', '🥛'],
  ['Хлеб и выпечка', 'Bread & Bakery', '🍞'],
  ['Мясо и мясные продукты', 'Meat', '🥩'],
  ['Консервы и готовая еда', 'Canned & Ready Food', '🥫'],
  ['Напитки', 'Beverages', '📦'],
  ['Бытовая химия', 'Household Chemicals', '🧴'],
  ['Товары для дома', 'Home Goods', '🧻'],
  ['Аптека', 'Pharmacy', '💊'],
  ['Косметика', 'Cosmetics', '💄'],
  ['Сладости', 'Sweets', '🍭'],
  ['Крупы и макароны', 'Grains & Pasta', '🌾'],
  ['Орехи и Сухофрукты', 'Nuts & Dried Fruits', '📦'],
  ['Масла и соусы', 'Oils & Sauces', '📦'],
  ['Замороженные продукты', 'Frozen', '🧊'],
  ['Рыба и морепродукты', 'Fish & Seafood', '📦'],
  ['Детское питание', 'Baby Food', '🍼'],
  ['Корм для животных', 'Pet Food', '🐾'],
].map(([name, nameEn, emoji], index) => ({
  id: `c${index + 1}`,
  name,
  nameEn,
  emoji,
  order: index + 1,
  isCustom: false,
  imageUrl: null,
}));

const created = (): CategoryRow[] =>
  AGE_2039_CATEGORIES.map((definition, index) => ({
    id: `new${index}`,
    name: definition.name,
    nameEn: definition.nameEn,
    emoji: definition.emoji,
    order: definition.order,
    isCustom: false,
    imageUrl: null,
  }));

describe('AGE-2039 section definitions', () => {
  it('define the four kit sections with RU, EN, ES names, an emoji icon and orders after 19', () => {
    expect(AGE_2039_CATEGORIES.map((definition) => definition.name)).toEqual([
      'Автотовары',
      'Сад и двор',
      'Праздники',
      'Спорт и фитнес',
    ]);
    for (const definition of AGE_2039_CATEGORIES) {
      expect(definition.nameEn).toMatch(/^[A-Z][A-Za-z &]+$/);
      expect(definition.nameEs).toMatch(/^[A-ZÁÉÍÓÚÑ][\p{Letter} ]+$/u);
      expect(definition.emoji).toMatch(/^\p{Extended_Pictographic}️?$/u);
    }
    expect(AGE_2039_CATEGORIES.map((definition) => definition.order)).toEqual([20, 21, 22, 23]);
    expect(() => validateDefinitions(AGE_2039_CATEGORIES)).not.toThrow();
  });

  it('rejects duplicate or blank definitions', () => {
    const [first] = AGE_2039_CATEGORIES;
    expect(() => validateDefinitions([first, { ...first, nameEn: 'Other', order: 99 }])).toThrow(
      SectionDefinitionError
    );
    expect(() => validateDefinitions([{ ...first, nameEs: '' }])).toThrow(SectionDefinitionError);
  });
});

describe('planSections', () => {
  it('creates all four sections on the verified catalog', () => {
    const plan = planSections(CATALOG, AGE_2039_CATEGORIES);
    expect(plan).toMatchObject({ create: 4, unchanged: 0, conflicts: 0, maxOtherOrder: 19 });
  });

  it('plans no change once the sections exist exactly as defined', () => {
    const plan = planSections([...CATALOG, ...created()], AGE_2039_CATEGORIES);
    expect(plan).toMatchObject({ create: 0, unchanged: 4, conflicts: 0, maxOtherOrder: 19 });
  });

  it('flags a section whose name exists with other fields', () => {
    const rows = created();
    rows[2] = { ...rows[2], emoji: '🎈' };
    const plan = planSections([...CATALOG, rows[2]], AGE_2039_CATEGORIES);
    expect(plan.conflicts).toBe(1);
    expect(plan.entries[2]).toMatchObject({ status: 'conflict' });
  });

  it('flags a name that differs only by case or ё', () => {
    const plan = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'автотовары', order: 40 }],
      AGE_2039_CATEGORIES
    );
    expect(plan.entries[0]).toMatchObject({ status: 'conflict' });
  });

  it('flags an order taken by another category', () => {
    const plan = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'Другое', nameEn: 'Other', order: 21 }],
      AGE_2039_CATEGORIES
    );
    expect(plan.entries[1]).toMatchObject({
      status: 'conflict',
      reason: 'order is taken by another category',
    });
  });

  it('flags new sections that would not come after the current maximum', () => {
    const plan = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'Другое', nameEn: 'Other', order: 30 }],
      AGE_2039_CATEGORIES
    );
    expect(plan.conflicts).toBe(4);
    expect(
      plan.entries.every((entry) => entry.reason === 'order is not after the current maximum')
    ).toBe(true);
  });

  it('flags an English name already used by another category', () => {
    const plan = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'Спорт', nameEn: 'sports & fitness', order: 0 }],
      AGE_2039_CATEGORIES
    );
    expect(plan.entries[3]).toMatchObject({ status: 'conflict' });
  });
});
