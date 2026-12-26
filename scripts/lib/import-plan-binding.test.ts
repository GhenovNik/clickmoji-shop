// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CellPlan } from '../../src/lib/services/emoji-batch-import';
import {
  applyBoundCells,
  approvedCreate,
  assertSamePlan,
  buildImportPlan,
  createFileLedger,
  ImportPlanError,
  parseImportPlan,
  plannedCell,
  sha256,
  type CreateState,
  type ImportPlan,
} from './import-plan-binding';

const SECTION = { id: 'sec-auto', name: 'Автотовары', emoji: '🚗' };

const cellPlan = (cell = 1, name = `Товар ${cell}`): CellPlan => ({
  ref: `batch-721#${cell}`,
  batch: 'batch-721',
  batchKind: 'universal',
  cell: { cell, name, nameEn: `Item ${cell}`, category: SECTION.name, action: 'create' },
  images: { ru: Buffer.from(`picture ${cell}`) },
  stored: {},
  product: { kind: 'create', categoryId: SECTION.id, categoryEmoji: SECTION.emoji },
});

function approvedPlan(
  plans: CellPlan[],
  files = [{ path: 'batch-721.jpg', sha256: 'a'.repeat(64) }]
) {
  return buildImportPlan(
    plans.map((plan) => plannedCell(plan, new Map(), undefined, STATE)),
    files
  );
}

const STATE: CreateState = {
  products: [],
  variants: [],
  categories: [SECTION],
  library: new Map(),
};

const bytesOf = (plan: ImportPlan) => Buffer.from(JSON.stringify(plan, null, 2) + '\n');

describe('approved import plan file', () => {
  it('is accepted only with its approved SHA-256 and a self-consistent hash', () => {
    const plan = approvedPlan([cellPlan(1), cellPlan(2)]);
    const bytes = bytesOf(plan);
    expect(parseImportPlan(bytes, sha256(bytes)).planHash).toBe(plan.planHash);
    expect(() => parseImportPlan(bytes, 'b'.repeat(64))).toThrow(/not the approved one/);
    const edited = Buffer.from(
      bytes.toString('utf8').replace('"kind": "create"', '"kind": "link"')
    );
    expect(() => parseImportPlan(edited, sha256(edited))).toThrow(
      /does not match the plan content/
    );
  });

  it('reports an approved create that is a link now, and a changed file', () => {
    const approved = approvedPlan([cellPlan(1)]);
    const linked = buildImportPlan(
      [
        plannedCell(
          {
            ...cellPlan(1),
            product: { kind: 'link', productId: 'p1', productName: 'Товар 1', categoryId: 'x' },
          },
          new Map(),
          undefined,
          STATE
        ),
      ],
      [{ path: 'batch-721.jpg', sha256: 'c'.repeat(64) }]
    );
    expect(() => assertSamePlan(approved, linked)).toThrow(
      /batch-721#1: action changed; batch-721\.jpg: content changed/
    );
    expect(() => assertSamePlan(approved, approvedPlan([cellPlan(1)]))).not.toThrow();
  });
});

describe('input file ledger', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'import-ledger-'));
    mkdirSync(join(dir, 'sheets'));
    writeFileSync(join(dir, 'sheets', 'batch-721.jpg'), 'sheet v1');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('records the SHA-256 of the exact bytes it returns', () => {
    const ledger = createFileLedger(join(dir, 'sheets'));
    expect(ledger.read(join(dir, 'sheets', 'batch-721.jpg')).toString()).toBe('sheet v1');
    expect(ledger.files()).toEqual([{ path: 'batch-721.jpg', sha256: sha256('sheet v1') }]);
  });

  it('refuses a sheet changed after the approval, and a file the approval does not list', () => {
    const approved = approvedPlan(
      [cellPlan(1)],
      [{ path: 'batch-721.jpg', sha256: sha256('sheet v1') }]
    );
    writeFileSync(join(dir, 'sheets', 'batch-721.jpg'), 'sheet v2');
    writeFileSync(join(dir, 'sheets', 'batch-721-1.png'), 'single cell');
    const ledger = createFileLedger(join(dir, 'sheets'), approved);
    expect(() => ledger.read(join(dir, 'sheets', 'batch-721.jpg'))).toThrow(
      /content changed after the approval/
    );
    expect(() => ledger.read(join(dir, 'sheets', 'batch-721-1.png'))).toThrow(
      /not in the approved plan/
    );
    writeFileSync(join(dir, 'outside.jpg'), 'x');
    expect(() => ledger.read(join(dir, 'outside.jpg'))).toThrow(/outside the sheet folder/);
  });
});

/** A catalogue substitute: what the planner, the create rule and the writer read and write. */
function fakeDb(state: {
  products?: { id: string; name: string; nameEn: string; categoryId: string }[];
  variants?: { id: string; name: string; nameEn: string; productId: string }[];
  emoji?: string;
  library?: { sourceRef: string; imageUrl: string; name: string; tags: string[] }[];
}) {
  const writes: string[] = [];
  const section = { ...SECTION, emoji: state.emoji ?? SECTION.emoji };
  const tx = {
    $executeRawUnsafe: vi.fn(async () => 0),
    product: {
      findMany: async () =>
        (state.products ?? []).map((p) => ({
          ...p,
          isGlobal: true,
          category: { name: SECTION.name },
        })),
      create: vi.fn(async () => writes.push('product')),
    },
    productVariant: { findMany: async () => state.variants ?? [] },
    category: { findMany: async () => [section] },
    emojiLibraryItem: {
      findMany: async ({ where }: { where: { sourceRef: { in: string[] } } }) =>
        (state.library ?? []).filter((row) => where.sourceRef.in.includes(row.sourceRef)),
      create: vi.fn(async () => writes.push('library')),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return { prisma: prisma as unknown as PrismaClient, tx, writes };
}

describe('bound apply: each cell is decided again under the lock by the same create rule', () => {
  const plans = [cellPlan(1), cellPlan(2)];
  const expected = approvedPlan(plans);

  it('the approved plan carries the full payload of every create', () => {
    const action = expected.cells[0].action;
    expect(action.kind).toBe('create');
    if (action.kind !== 'create') return;
    expect(action.payload.product).toEqual({
      name: 'Товар 1',
      nameEn: 'Item 1',
      nameEs: null,
      imageTextLocale: 'none',
      emoji: '🚗',
      categoryId: SECTION.id,
      isGlobal: true,
      isCustom: true,
      imageUrl: '@upload:ru',
      imageUrlEn: null,
      localizedImages: null,
    });
    expect(action.payload.library).toEqual([
      expect.objectContaining({
        sourceRef: 'batch-721#1',
        locale: null,
        groupKey: 'batch-721#1',
        source: 'batch',
      }),
    ]);
  });

  it('binds the Spanish name to the approved create', () => {
    const plan = cellPlan();
    plan.cell.nameEs = 'Artículo';
    const approved = approvedPlan([plan]);
    expect(approved.cells[0].action).toMatchObject({
      payload: { product: { nameEs: 'Artículo' } },
    });
    plan.cell.nameEs = 'Otro';
    expect(() => assertSamePlan(approved, approvedPlan([plan]))).toThrow(/action changed/);
  });

  it('the unchanged plan is executed: every cell written with exactly its payload', async () => {
    const { prisma, tx, writes } = fakeDb({});
    let uploads = 0;
    const upload = vi.fn(async () => `https://u/item-${++uploads}.webp`);
    const apply = vi.fn();
    const results = await applyBoundCells({ prisma, plans, expected, upload, apply });
    expect(results.map((r) => r.product)).toEqual(['created', 'created']);
    expect(apply).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(writes).toEqual(['library', 'product', 'library', 'product']);
    expect(tx.product.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: 'Товар 1',
        emoji: '🚗',
        categoryId: SECTION.id,
        imageUrl: 'https://u/item-1.webp',
        imageUrlEn: null,
      }),
    });
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringMatching(/^LOCK TABLE categories, products/)
    );
  });

  it.each([
    [
      'a product with the Russian name',
      { products: [{ id: 'p', name: 'Товар 1', nameEn: 'Other', categoryId: SECTION.id }] },
    ],
    [
      'a product with the English name',
      { products: [{ id: 'p', name: 'Другое', nameEn: 'item 1', categoryId: SECTION.id }] },
    ],
    [
      'a variant with the Russian name',
      { variants: [{ id: 'v', name: 'Товар 1', nameEn: 'Other', productId: 'x' }] },
    ],
    [
      'a variant with the English name',
      { variants: [{ id: 'v', name: 'Другое', nameEn: 'Item 1', productId: 'x' }] },
    ],
    ['a new section icon with the same section id', { emoji: '🚙' }],
    [
      'a library record under the reference',
      {
        library: [{ sourceRef: 'batch-721#1', imageUrl: 'https://u/o.webp', name: 'x', tags: [] }],
      },
    ],
  ])('after the approval %s: 0 uploads, 0 writes, the run stops', async (_label, change) => {
    const { prisma, writes } = fakeDb(change);
    const upload = vi.fn(async () => 'https://u/x.webp');
    const apply = vi.fn();
    await expect(applyBoundCells({ prisma, plans, expected, upload, apply })).rejects.toThrow(
      /batch-721#1: action differs from the approved plan/
    );
    expect(upload).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('cells outside the approved plan are refused before any transaction', async () => {
    const { prisma } = fakeDb({});
    await expect(
      applyBoundCells({ prisma, plans: [...plans, cellPlan(3)], expected, upload: vi.fn() })
    ).rejects.toBeInstanceOf(ImportPlanError);
    expect(
      (prisma as unknown as { $transaction: ReturnType<typeof vi.fn> }).$transaction
    ).not.toHaveBeenCalled();
  });
});

describe('approved create rule', () => {
  const cell = cellPlan(1);
  const decide = (state: Partial<CreateState>) =>
    approvedCreate(
      cell.ref,
      cell.cell,
      'text',
      { ru: Buffer.from('ru'), en: Buffer.from('en') },
      {
        ...STATE,
        ...state,
      }
    );

  it('a text cell stores the English picture in the column and the dictionary, and a second library record', () => {
    const decision = decide({});
    expect(decision.kind).toBe('create');
    if (decision.kind !== 'create') return;
    expect(decision.payload.product).toMatchObject({
      imageTextLocale: 'ru',
      imageUrlEn: '@upload:en',
      localizedImages: { en: '@upload:en' },
    });
    expect(decision.payload.library.map((r) => [r.sourceRef, r.locale])).toEqual([
      ['batch-721#1', 'ru'],
      ['batch-721#1:en', 'en'],
    ]);
  });

  it('refuses a missing or duplicated section and a non-create cell', () => {
    expect(decide({ categories: [] }).kind).toBe('create-refused');
    expect(decide({ categories: [SECTION, { ...SECTION, id: 'dup' }] }).kind).toBe(
      'create-refused'
    );
    expect(
      approvedCreate(cell.ref, { ...cell.cell, refresh: true }, 'universal', cell.images, STATE)
        .kind
    ).toBe('create-refused');
  });
});
