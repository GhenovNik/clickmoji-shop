// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CellPlan } from '../../src/lib/services/emoji-batch-import';
import {
  applyBoundCells,
  assertSamePlan,
  buildImportPlan,
  createFileLedger,
  ImportPlanError,
  parseImportPlan,
  plannedCell,
  sha256,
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
    plans.map((plan) => plannedCell(plan, new Map(), undefined)),
    files
  );
}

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
          undefined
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

/** A catalogue substitute: what loadCatalogIndex and storedPictures read inside the transaction. */
function fakeDb(state: {
  products: { id: string; name: string; categoryId: string }[];
  library: { sourceRef: string; imageUrl: string; name: string; tags: string[] }[];
}) {
  const tx = {
    $executeRawUnsafe: vi.fn(async () => 0),
    product: {
      findMany: async () =>
        state.products.map((p) => ({ ...p, isGlobal: true, category: { name: SECTION.name } })),
    },
    productVariant: { findMany: async () => [] },
    category: { findMany: async () => [SECTION] },
    emojiLibraryItem: {
      findMany: async ({ where }: { where: { sourceRef: { in: string[] } } }) =>
        state.library.filter((row) => where.sourceRef.in.includes(row.sourceRef)),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return { prisma: prisma as unknown as PrismaClient, tx };
}

describe('bound apply: each cell is planned again under the lock before any effect', () => {
  const plans = [cellPlan(1), cellPlan(2)];
  const expected = approvedPlan(plans);

  it('the unchanged plan is executed: every cell created', async () => {
    const { prisma, tx } = fakeDb({ products: [], library: [] });
    const upload = vi.fn(async () => 'https://u/x.webp');
    const apply = vi.fn(async (_db: PrismaClient, plan: CellPlan) => ({
      ref: plan.ref,
      name: plan.cell.name,
      uploaded: 1,
      changed: true,
      product: 'created' as const,
    }));
    const results = await applyBoundCells({ prisma, plans, expected, upload, apply });
    expect(results.map((r) => r.product)).toEqual(['created', 'created']);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringMatching(/^LOCK TABLE categories, products/)
    );
  });

  it('a same-named product that appeared after the check: the approved create is refused, not linked', async () => {
    const { prisma } = fakeDb({
      products: [{ id: 'p-late', name: 'Товар 1', categoryId: SECTION.id }],
      library: [],
    });
    const upload = vi.fn(async () => 'https://u/x.webp');
    const apply = vi.fn();
    await expect(applyBoundCells({ prisma, plans, expected, upload, apply })).rejects.toThrow(
      /batch-721#1: action differs from the approved plan/
    );
    expect(apply).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('a library record that appeared under the reference: refused before any upload', async () => {
    const { prisma } = fakeDb({
      products: [],
      library: [
        { sourceRef: 'batch-721#1', imageUrl: 'https://u/other.webp', name: 'x', tags: [] },
      ],
    });
    const apply = vi.fn();
    const upload = vi.fn();
    await expect(applyBoundCells({ prisma, plans, expected, upload, apply })).rejects.toThrow(
      /stored differs/
    );
    expect(apply).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('a write that did not create is rolled back and stops the run', async () => {
    const { prisma } = fakeDb({ products: [], library: [] });
    const apply = vi.fn(async (_db: PrismaClient, plan: CellPlan) => ({
      ref: plan.ref,
      name: plan.cell.name,
      uploaded: 0,
      changed: false,
      product: 'conflict' as const,
      conflict: 'x',
    }));
    await expect(
      applyBoundCells({ prisma, plans, expected, upload: vi.fn(), apply })
    ).rejects.toThrow(/instead of the approved create/);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('cells outside the approved plan are refused before any transaction', async () => {
    const { prisma } = fakeDb({ products: [], library: [] });
    await expect(
      applyBoundCells({ prisma, plans: [...plans, cellPlan(3)], expected, upload: vi.fn() })
    ).rejects.toBeInstanceOf(ImportPlanError);
    expect(
      (prisma as unknown as { $transaction: ReturnType<typeof vi.fn> }).$transaction
    ).not.toHaveBeenCalled();
  });
});
