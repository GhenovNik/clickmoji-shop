// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { AGE_2039_CATEGORIES } from '../db-categories';
import {
  applySections,
  planSections,
  PlanChangedError,
  previewSections,
  SectionConflictError,
  SectionDefinitionError,
  validateDefinitions,
  type CategoryRow,
  type SectionDb,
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
  nameEs: null,
  emoji,
  order: index + 1,
  isCustom: false,
  imageUrl: null,
}));

const created = (start = 20): CategoryRow[] =>
  AGE_2039_CATEGORIES.map((definition, index) => ({
    id: `new${index}`,
    name: definition.name,
    nameEn: definition.nameEn,
    nameEs: definition.nameEs,
    emoji: definition.emoji,
    order: start + index,
    isCustom: false,
    imageUrl: null,
  }));

/** In-memory substitute for the Prisma transaction surface the section functions use. */
function fakeDb(rows: CategoryRow[], onRead?: (read: number) => void) {
  const state = { rows: [...rows], creates: 0, statements: [] as string[], reads: 0 };
  const tx = {
    $executeRawUnsafe: async (sql: string) => {
      state.statements.push(sql);
      return 0;
    },
    category: {
      findMany: async () => {
        state.reads++;
        onRead?.(state.reads);
        return [...state.rows].sort((a, b) => a.order - b.order);
      },
      create: async ({ data }: { data: Omit<CategoryRow, 'id'> }) => {
        state.creates++;
        const row = { id: `c-${state.creates}`, ...data };
        state.rows.push(row);
        return row;
      },
    },
  };
  const db = {
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      const snapshot = [...state.rows];
      try {
        return await fn(tx);
      } catch (error) {
        state.rows = snapshot;
        throw error;
      }
    },
  } as unknown as SectionDb;
  return { db, state };
}

describe('AGE-2039 section definitions', () => {
  it('define the four kit sections with RU, EN, ES names and an emoji icon', () => {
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
      expect(Object.keys(definition).sort()).toEqual(['emoji', 'name', 'nameEn', 'nameEs']);
    }
    expect(() => validateDefinitions(AGE_2039_CATEGORIES)).not.toThrow();
  });

  it('rejects duplicate or blank definitions', () => {
    const [first] = AGE_2039_CATEGORIES;
    expect(() => validateDefinitions([first, { ...first, nameEn: 'Other' }])).toThrow(
      SectionDefinitionError
    );
    expect(() => validateDefinitions([{ ...first, nameEs: '' }])).toThrow(SectionDefinitionError);
  });
});

describe('planSections', () => {
  it('places the four sections at 20–23 on the verified catalog (highest order 19)', () => {
    const plan = planSections(CATALOG, AGE_2039_CATEGORIES);
    expect(plan).toMatchObject({ create: 4, unchanged: 0, conflicts: 0, maxOtherOrder: 19 });
    expect(plan.entries.map((entry) => entry.order)).toEqual([20, 21, 22, 23]);
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('places them after another maximum: max + 1 … max + 4', () => {
    const catalog = [
      ...CATALOG,
      { ...CATALOG[0], id: 'x', name: 'Другое', nameEn: 'Other', order: 37 },
    ];
    const plan = planSections(catalog, AGE_2039_CATEGORIES);
    expect(plan.entries.map((entry) => entry.order)).toEqual([38, 39, 40, 41]);
    expect(plan.planHash).not.toBe(planSections(CATALOG, AGE_2039_CATEGORIES).planHash);
    expect(planSections([], AGE_2039_CATEGORIES).entries.map((e) => e.order)).toEqual([1, 2, 3, 4]);
  });

  it('plans no change once the sections exist exactly as planned', () => {
    const plan = planSections([...CATALOG, ...created()], AGE_2039_CATEGORIES);
    expect(plan).toMatchObject({ create: 0, unchanged: 4, conflicts: 0, maxOtherOrder: 19 });
  });

  it('gives the same hash for the same catalog and another for a changed one', () => {
    const a = planSections(CATALOG, AGE_2039_CATEGORIES).planHash;
    expect(planSections([...CATALOG].reverse(), AGE_2039_CATEGORIES).planHash).toBe(a);
    const renamed = CATALOG.map((row) => (row.order === 19 ? { ...row, order: 25 } : row));
    expect(planSections(renamed, AGE_2039_CATEGORIES).planHash).not.toBe(a);
  });

  it('flags a section whose name exists with other fields', () => {
    const rows = created();
    rows[2] = { ...rows[2], emoji: '🎈' };
    const plan = planSections([...CATALOG, rows[2]], AGE_2039_CATEGORIES);
    expect(plan.conflicts).toBe(1);
    expect(plan.entries[2]).toMatchObject({ status: 'conflict' });
  });

  it('flags an existing section at another order', () => {
    const rows = created(30);
    const plan = planSections([...CATALOG, ...rows], AGE_2039_CATEGORIES);
    expect(plan.conflicts).toBe(4);
  });

  it('flags a name that differs only by case or ё', () => {
    const plan = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'автотовары', order: 0 }],
      AGE_2039_CATEGORIES
    );
    expect(plan.entries[0]).toMatchObject({ status: 'conflict' });
  });

  it('flags an English name already used by another category', () => {
    const plan = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'Спорт', nameEn: 'sports & fitness', order: 0 }],
      AGE_2039_CATEGORIES
    );
    expect(plan.entries[3]).toMatchObject({ status: 'conflict' });
  });
});

describe('applySections with a substitute database', () => {
  it('writes the approved plan under the lock and reads it back', async () => {
    const { db, state } = fakeDb(CATALOG);
    const approved = (await previewSections(db, AGE_2039_CATEGORIES)).planHash;
    expect(state.statements).toEqual(['SET TRANSACTION READ ONLY']);
    const result = await applySections(db, AGE_2039_CATEGORIES, approved);
    expect(result).toMatchObject({ created: 4, readback: true });
    expect(state.statements[1]).toBe('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
    expect(state.rows.slice(19).map((row) => row.order)).toEqual([20, 21, 22, 23]);
    expect(state.rows.slice(19).map((row) => row.nameEs)).toEqual(
      AGE_2039_CATEGORIES.map((section) => section.nameEs)
    );
  });

  it('refuses without an approved hash and with a hash of another plan', async () => {
    const { db, state } = fakeDb(CATALOG);
    await expect(applySections(db, AGE_2039_CATEGORIES, '')).rejects.toBeInstanceOf(
      PlanChangedError
    );
    await expect(applySections(db, AGE_2039_CATEGORIES, 'a'.repeat(64))).rejects.toBeInstanceOf(
      PlanChangedError
    );
    expect(state.creates).toBe(0);
  });

  it('refuses when the catalog changed between preview and the locked plan', async () => {
    const { db, state } = fakeDb(CATALOG);
    const approved = (await previewSections(db, AGE_2039_CATEGORIES)).planHash;
    // Another category appears after the preview: the locked plan moves the sections to 21–24.
    state.rows.push({ ...CATALOG[0], id: 'late', name: 'Новое', nameEn: 'New', order: 20 });
    await expect(applySections(db, AGE_2039_CATEGORIES, approved)).rejects.toBeInstanceOf(
      PlanChangedError
    );
    expect(state.creates).toBe(0);
  });

  it('refuses a conflicting plan before any insert', async () => {
    const { db, state } = fakeDb([...CATALOG, { ...created()[2], emoji: '🎈' }]);
    const approved = planSections(state.rows, AGE_2039_CATEGORIES).planHash;
    await expect(applySections(db, AGE_2039_CATEGORIES, approved)).rejects.toBeInstanceOf(
      SectionConflictError
    );
    expect(state.creates).toBe(0);
  });
});
