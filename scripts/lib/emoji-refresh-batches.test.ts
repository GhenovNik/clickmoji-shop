// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeName } from '../emoji-batches';
import {
  changedRefreshBatches,
  isRefreshId,
  legacyLabelsOf,
  mergeRefreshManifest,
  planRefreshBatches,
  refreshProductsOf,
  staleRefreshFiles,
  type RefreshProduct,
} from './emoji-refresh-batches';
import { parseUsCandidates, type ManifestEntry } from './emoji-us-batches';

const DOCS = fileURLToPath(new URL('../../docs/emoji-batches/', import.meta.url));
const readJson = (name: string) => JSON.parse(readFileSync(`${DOCS}${name}`, 'utf8')) as unknown;

const NONE = { textNames: new Set<string>(), hints: new Map<string, string>(), reserved: [] };

describe('refresh plan of the dated snapshot (AGE-1465)', () => {
  const products = refreshProductsOf(readJson('catalog-snapshot-2026-11-25.json'));
  const us = parseUsCandidates(readJson('candidates-us.json'));
  const manifest = readJson('manifest.json') as ManifestEntry[];
  const plan = () =>
    planRefreshBatches(products, {
      ...legacyLabelsOf(manifest),
      reserved: [...us.redo, ...us.categories.flatMap((g) => g.products)].flatMap((p) => [
        p.name,
        p.nameEn,
      ]),
    });
  const cells = plan().flatMap((batch) => batch.items.map((item) => ({ batch, item })));

  it('has one update-image cell for every existing product, and only those', () => {
    expect(products).toHaveLength(350);
    expect(cells).toHaveLength(350);
    expect(cells.every(({ item }) => item.action === 'update-image')).toBe(true);
    const planned = cells.map(({ item }) => normalizeName(item.name)).sort();
    const existing = products.map((p) => normalizeName(p.name)).sort();
    expect(planned).toEqual(existing);
    expect(new Set(planned).size).toBe(350);
  });

  it('splits 314 text-free products into 35 batches and 36 labelled products into 4 text batches', () => {
    const batches = plan();
    const universal = batches.filter((b) => b.kind === 'universal');
    const text = batches.filter((b) => b.kind === 'text');
    expect(universal).toHaveLength(35);
    expect(text).toHaveLength(4);
    expect(universal.flatMap((b) => b.items).filter((i) => i.text)).toEqual([]);
    expect(text.flatMap((b) => b.items).every((i) => i.text === true)).toBe(true);
    expect(text.flatMap((b) => b.items)).toHaveLength(36);
    expect(universal.map((b) => b.items.length).at(-1)).toBe(8);
    expect(batches.every((b) => b.items.length <= 9)).toBe(true);
  });

  it('uses IDs from batch-101 and text-101 only, disjoint from the original plan and the US expansion', () => {
    const ids = plan().map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => isRefreshId(id))).toBe(true);
    expect(ids[0]).toBe('batch-101');
    expect(ids).toContain('text-101');
    for (const legacy of ['batch-014', 'text-009', 'batch-015', 'batch-016', 'text-010']) {
      expect(ids).not.toContain(legacy);
    }
  });

  it('is reproducible: the same input gives the same plan', () => {
    expect(JSON.stringify(plan())).toBe(JSON.stringify(plan()));
  });

  it('never plans a US new product as a refresh target', () => {
    const names = new Set(cells.map(({ item }) => normalizeName(item.name)));
    for (const p of us.categories.flatMap((g) => g.products)) {
      expect(names.has(normalizeName(p.name))).toBe(false);
      expect(names.has(normalizeName(p.nameEn))).toBe(false);
    }
  });

  it('carries the historical prompt description into the cell of the same product', () => {
    const [batch] = planRefreshBatches([{ category: 'Овощи', name: 'Лук', nameEn: 'Onion' }], {
      ...NONE,
      hints: new Map([['лук', 'a bulb of yellow onion']]),
    });
    expect(batch!.items[0]!.hint).toBe('a bulb of yellow onion');
  });
});

describe('refreshProductsOf', () => {
  it('reads a fresh inventory export with ids, and ignores its variants', () => {
    const inventory = {
      format: 'clickmoji-catalog-inventory',
      version: 1,
      categories: [
        {
          name: 'Овощи',
          products: [
            {
              id: 'prod-1',
              name: 'Авокадо',
              nameEn: 'Avocado',
              variants: [{ id: 'var-1', name: 'Хасс', nameEn: 'Hass' }],
            },
          ],
        },
      ],
    };
    expect(refreshProductsOf(inventory)).toEqual([
      { id: 'prod-1', category: 'Овощи', name: 'Авокадо', nameEn: 'Avocado' },
    ]);
  });

  it('fails closed on an unknown inventory version and on a product without a name', () => {
    expect(() =>
      refreshProductsOf({ format: 'clickmoji-catalog-inventory', version: 2, categories: [] })
    ).toThrow(/version/);
    expect(() =>
      refreshProductsOf({ categories: [{ name: 'Овощи', products: [{ nameEn: 'Leek' }] }] })
    ).toThrow(/name/);
  });
});

describe('planRefreshBatches fails closed', () => {
  const pair = (name: string, nameEn: string, category = 'Овощи'): RefreshProduct => ({
    category,
    name,
    nameEn,
  });

  it('refuses a product whose name another product in another category already has', () => {
    expect(() =>
      planRefreshBatches([pair('Лук', 'Onion'), pair('Лук', 'Onion', 'Специи')], NONE)
    ).toThrow(/repeats the name/);
  });

  it('refuses an English name that repeats another product name', () => {
    expect(() =>
      planRefreshBatches([pair('Лук', 'Onion'), pair('Репчатый лук', 'Лук')], NONE)
    ).toThrow(/repeats the name/);
  });

  it('accepts a product whose Russian and English names coincide', () => {
    expect(() => planRefreshBatches([pair('Кола', 'Кола')], NONE)).not.toThrow();
  });

  it('leaves a product the US ledger owns out of the refresh, so a fresh inventory still refreshes the rest', () => {
    const batches = planRefreshBatches([pair('Брауни', 'Brownie'), pair('Кола', 'Кола')], {
      ...NONE,
      reserved: ['Брауни'],
    });
    const names = batches.flatMap((batch) => batch.items.map((item) => item.name));
    expect(names).toEqual(['Кола']);
  });

  it('keeps the US-owned name when it is only the English name of a product', () => {
    const batches = planRefreshBatches([pair('Брауни', 'Brownie'), pair('Кола', 'Кола')], {
      ...NONE,
      reserved: ['Brownie'],
    });
    expect(batches.flatMap((b) => b.items.map((i) => i.name))).toEqual(['Кола']);
  });

  it('refuses a plan with no refreshable product, since it would delete every refresh batch', () => {
    expect(() => planRefreshBatches([], NONE)).toThrow(/no refreshable product/);
    expect(() =>
      planRefreshBatches([pair('Брауни', 'Brownie')], { ...NONE, reserved: ['Брауни'] })
    ).toThrow(/no refreshable product/);
  });

  it('marks every refresh cell, so the importer treats it as a refresh (AGE-1465)', () => {
    const [batch] = planRefreshBatches([pair('Кола', 'Кола')], NONE);
    expect(batch!.items).toEqual([expect.objectContaining({ refresh: true })]);
  });

  it('stops before an ID with a fourth digit: the 899th batch is batch-999, the 900th would be batch-1000', () => {
    const products = Array.from({ length: 9 * 899 }, (_, i) =>
      pair(`Товар ${i}`, `Item ${i}`, 'Овощи')
    );
    const batches = planRefreshBatches(products, NONE);
    expect(batches.at(-1)!.id).toBe('batch-999');
    expect(() => planRefreshBatches([...products, pair('Лишний', 'Extra')], NONE)).toThrow(
      /more than 899/
    );
  });
});

describe('changedRefreshBatches', () => {
  const pair = (name: string, nameEn: string): RefreshProduct => ({
    category: 'Овощи',
    name,
    nameEn,
  });
  it('lists the batches whose cells name other products, and the new ones', () => {
    const before = planRefreshBatches([pair('Кола', 'Кола'), pair('Лимон', 'Lemon')], NONE);
    const after = planRefreshBatches([pair('Сок', 'Juice'), pair('Кола', 'Кола')], NONE);
    const existing = before.map((batch) => ({
      batch: batch.id,
      kind: batch.kind,
      file: `${batch.id}.png`,
      cells: batch.items.map((item, i) => ({ cell: i + 1, ...item })),
    })) as ManifestEntry[];
    expect(changedRefreshBatches(existing, after)).toEqual(['batch-101']);
    expect(changedRefreshBatches(existing, before)).toEqual([]);
  });
});

describe('mergeRefreshManifest and staleRefreshFiles', () => {
  const entry = (batch: string, name = 'X'): ManifestEntry => ({
    batch,
    kind: 'universal',
    file: `${batch}.png`,
    cells: [{ cell: 1, category: 'Овощи', name, nameEn: name, action: 'create' }],
  });
  const planned = (id: string, name: string) =>
    planRefreshBatches([{ category: 'Овощи', name, nameEn: name }], NONE).map((b) => ({
      ...b,
      id,
    }));

  it('keeps every non-refresh entry as it is and replaces the refresh ones in place', () => {
    const existing = [entry('batch-014'), entry('batch-101', 'Old'), entry('batch-015')];
    const merged = mergeRefreshManifest(existing, planned('batch-101', 'Новый'));
    expect(merged.map((e) => e.batch)).toEqual(['batch-014', 'batch-101', 'batch-015']);
    expect(merged[0]).toBe(existing[0]);
    expect(merged[1]!.cells[0]!.name).toBe('Новый');
  });

  it('drops refresh entries that the plan no longer produces, and is stable on a re-run', () => {
    const existing = [entry('batch-014'), entry('batch-101'), entry('batch-140')];
    const once = mergeRefreshManifest(existing, planned('batch-101', 'Лук'));
    expect(once.map((e) => e.batch)).toEqual(['batch-014', 'batch-101']);
    expect(mergeRefreshManifest(once, planned('batch-101', 'Лук'))).toEqual(once);
  });

  it('lists only refresh batch files that the plan does not produce', () => {
    const names = ['batch-014.md', 'batch-101.md', 'batch-140.md', 'text-101.md', 'batch.md'];
    expect(staleRefreshFiles(names, planned('batch-101', 'Лук'))).toEqual([
      'batch-140.md',
      'text-101.md',
    ]);
  });

  it('reads labels and hints from the historical entries only', () => {
    const labelled: ManifestEntry = {
      batch: 'text-009',
      kind: 'text',
      file: 'text-009.png',
      cells: [
        {
          cell: 1,
          category: 'Овощи',
          name: 'Кефир',
          nameEn: 'Kefir',
          action: 'create',
          text: true,
          hint: 'a jar',
        },
      ],
    };
    const refresh: ManifestEntry = {
      ...labelled,
      batch: 'text-101',
      cells: [{ ...labelled.cells[0]!, name: 'Сок' }],
    };
    const labels = legacyLabelsOf([labelled, refresh]);
    expect([...labels.textNames]).toEqual(['кефир']);
    expect(labels.hints.get('кефир')).toBe('a jar');
  });
});
