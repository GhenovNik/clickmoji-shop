import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  applyCell,
  loadCatalogIndex,
  planProduct,
  storedPictures,
  type AppliedCell,
  type CellPlan,
  type ProductPlan,
  type ReplacementAuthorization,
  type StoredPicture,
  type Uploader,
} from '../../src/lib/services/emoji-batch-import';

/**
 * An approved emoji import plan (AGE-2039). The preview of `scripts/emoji-import.ts --check-catalog
 * --plan-out FILE` writes it; the operator approves it; `--apply --expected-plan FILE
 * --expected-plan-sha256 HEX` executes only that plan. It binds:
 *   - every cell: its manifest identity, the catalogue action (create in a section, link to a
 *     product, ...), the library records already stored under its reference, and the SHA-256 of
 *     the normalized pictures that would be uploaded;
 *   - every input file the run reads (sheets and single-cell pictures) by SHA-256.
 * Without these flags the importer behaves exactly as before.
 */
export const IMPORT_PLAN_KIND = 'emoji-import-expected-plan';

export class ImportPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportPlanError';
  }
}

export type PlannedAction =
  | { kind: 'create'; categoryId: string }
  | { kind: 'link'; productId: string }
  | { kind: 'variant'; variantId: string }
  | { kind: 'category'; categoryId: string }
  | { kind: 'library-only'; reason: ProductPlan['kind'] };

type StoredRecord = { imageUrl: string; name: string; tags: string[] } | null;

export type PlannedCell = {
  ref: string;
  name: string;
  nameEn: string;
  category: string;
  action: PlannedAction;
  replacement: ReplacementAuthorization | null;
  stored: { ru: StoredRecord; en: StoredRecord };
  images: { ru: string; en: string | null };
};

export type PlannedFile = { path: string; sha256: string };

export type ImportPlan = {
  kind: typeof IMPORT_PLAN_KIND;
  version: 1;
  planHash: string;
  cells: PlannedCell[];
  files: PlannedFile[];
};

const HEX64 = /^[0-9a-f]{64}$/;
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export function actionOf(plan: ProductPlan): PlannedAction {
  switch (plan.kind) {
    case 'create':
      return { kind: 'create', categoryId: plan.categoryId };
    case 'link':
      return { kind: 'link', productId: plan.productId };
    case 'variant':
      return { kind: 'variant', variantId: plan.variantId };
    case 'category':
      return { kind: 'category', categoryId: plan.categoryId };
    default:
      return { kind: 'library-only', reason: plan.kind };
  }
}

const storedRecord = (picture: StoredPicture | undefined): StoredRecord =>
  picture ? { imageUrl: picture.imageUrl, name: picture.name, tags: [...picture.tags] } : null;

/** The plan entry of one cell, from the same values the apply would use. */
export function plannedCell(
  plan: CellPlan,
  stored: Map<string, StoredPicture>,
  replacement: ReplacementAuthorization | undefined
): PlannedCell {
  return {
    ref: plan.ref,
    name: plan.cell.name,
    nameEn: plan.cell.nameEn,
    category: plan.cell.category,
    action: actionOf(plan.product),
    replacement: replacement ?? null,
    stored: {
      ru: storedRecord(stored.get(plan.ref)),
      en: storedRecord(stored.get(`${plan.ref}:en`)),
    },
    images: { ru: sha256(plan.images.ru), en: plan.images.en ? sha256(plan.images.en) : null },
  };
}

function hashOf(cells: PlannedCell[], files: PlannedFile[]) {
  return sha256(JSON.stringify({ kind: IMPORT_PLAN_KIND, version: 1, cells, files }));
}

export function buildImportPlan(cells: PlannedCell[], files: PlannedFile[]): ImportPlan {
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    kind: IMPORT_PLAN_KIND,
    version: 1,
    planHash: hashOf(cells, sortedFiles),
    cells,
    files: sortedFiles,
  };
}

/**
 * Parses the approved plan from its exact bytes. The SHA-256 of the file must be the approved one,
 * and the plan hash inside must match its own content.
 */
export function parseImportPlan(bytes: Buffer, expectedSha256: string): ImportPlan {
  if (!HEX64.test(expectedSha256))
    throw new ImportPlanError('The approved plan SHA-256 is invalid.');
  if (sha256(bytes) !== expectedSha256) {
    throw new ImportPlanError('The plan file is not the approved one (SHA-256 differs).');
  }
  let plan: ImportPlan;
  try {
    plan = JSON.parse(bytes.toString('utf8')) as ImportPlan;
  } catch {
    throw new ImportPlanError('The plan file is not JSON.');
  }
  if (
    plan?.kind !== IMPORT_PLAN_KIND ||
    plan.version !== 1 ||
    !HEX64.test(plan.planHash ?? '') ||
    !Array.isArray(plan.cells) ||
    !Array.isArray(plan.files) ||
    plan.cells.length === 0 ||
    plan.files.length === 0
  ) {
    throw new ImportPlanError('The plan file has an unknown format.');
  }
  if (hashOf(plan.cells, plan.files) !== plan.planHash) {
    throw new ImportPlanError('The plan hash does not match the plan content.');
  }
  return plan;
}

const canonical = (value: unknown) => JSON.stringify(value);

/** Every difference between the approved plan and the plan computed now, in words. */
export function planDeviations(expected: ImportPlan, actual: ImportPlan): string[] {
  const deviations: string[] = [];
  const actualCells = new Map(actual.cells.map((cell) => [cell.ref, cell]));
  const expectedRefs = new Set(expected.cells.map((cell) => cell.ref));
  for (const cell of expected.cells) {
    const now = actualCells.get(cell.ref);
    if (!now) {
      deviations.push(`${cell.ref}: not planned now`);
      continue;
    }
    for (const field of [
      'name',
      'nameEn',
      'category',
      'action',
      'replacement',
      'stored',
      'images',
    ] as const) {
      if (canonical(cell[field]) !== canonical(now[field])) {
        deviations.push(`${cell.ref}: ${field} changed`);
      }
    }
  }
  for (const cell of actual.cells) {
    if (!expectedRefs.has(cell.ref)) deviations.push(`${cell.ref}: not in the approved plan`);
  }
  const actualFiles = new Map(actual.files.map((file) => [file.path, file.sha256]));
  for (const file of expected.files) {
    const now = actualFiles.get(file.path);
    if (now === undefined) deviations.push(`${file.path}: not read`);
    else if (now !== file.sha256) deviations.push(`${file.path}: content changed`);
  }
  const expectedFiles = new Set(expected.files.map((file) => file.path));
  for (const file of actual.files) {
    if (!expectedFiles.has(file.path)) deviations.push(`${file.path}: not in the approved plan`);
  }
  if (deviations.length === 0 && actual.planHash !== expected.planHash) {
    deviations.push('plan hash differs');
  }
  return deviations;
}

export function assertSamePlan(expected: ImportPlan, actual: ImportPlan) {
  const deviations = planDeviations(expected, actual);
  if (deviations.length > 0) {
    throw new ImportPlanError(
      `The plan differs from the approved one; nothing was uploaded or written: ${deviations
        .slice(0, 10)
        .join('; ')}${deviations.length > 10 ? `; and ${deviations.length - 10} more` : ''}`
    );
  }
}

/**
 * Reads input files once and records their SHA-256. The bytes it returns are the bytes it hashed,
 * so the pictures cut from them are exactly the approved ones. With an approved plan, a file that is
 * not in it or whose content differs is refused before its bytes are used.
 */
export function createFileLedger(
  dir: string,
  expected?: ImportPlan,
  readBytes: (path: string) => Buffer = (path) => readFileSync(path)
) {
  const root = realpathSync(resolve(dir));
  const approved = expected ? new Map(expected.files.map((f) => [f.path, f.sha256])) : null;
  const seen = new Map<string, string>();
  return {
    read(path: string): Buffer {
      const name = relative(root, realpathSync(resolve(path)));
      if (name === '' || name.startsWith('..') || isAbsolute(name)) {
        throw new ImportPlanError(`An input file is outside the sheet folder: ${path}`);
      }
      const bytes = readBytes(path);
      const digest = sha256(bytes);
      if (approved) {
        const want = approved.get(name);
        if (want === undefined) {
          throw new ImportPlanError(
            `${name}: not in the approved plan; nothing was uploaded or written.`
          );
        }
        if (want !== digest) {
          throw new ImportPlanError(
            `${name}: content changed after the approval; nothing was uploaded or written.`
          );
        }
      }
      const before = seen.get(name);
      if (before !== undefined && before !== digest) {
        throw new ImportPlanError(`${name}: content changed while the run read it.`);
      }
      seen.set(name, digest);
      return bytes;
    },
    files(): PlannedFile[] {
      return [...seen].map(([path, digest]) => ({ path, sha256: digest }));
    },
  };
}

const EXPECTED_RESULT: Record<PlannedAction['kind'], AppliedCell['product'][]> = {
  create: ['created'],
  link: ['linked'],
  variant: ['variant'],
  category: ['category'],
  'library-only': ['library-only', 'superseded', 'ambiguous', 'ambiguous-variant', 'not-found'],
};

// Every table the plan of a cell depends on. SHARE ROW EXCLUSIVE lets readers in and keeps every
// other writer (the app included) out until this cell is written or rolled back.
const LOCK_SQL =
  'LOCK TABLE categories, products, product_variants, emoji_library_items IN SHARE ROW EXCLUSIVE MODE';

export type BoundApplyOptions = {
  prisma: PrismaClient;
  plans: CellPlan[];
  expected: ImportPlan;
  upload: Uploader;
  /** Product ids the selected cells name, for the catalogue index (see loadCatalogIndex). */
  boundIds?: readonly string[];
  onResult?: (result: AppliedCell) => void;
  /** Substitutable for tests; the real cell writer by default. */
  apply?: typeof applyCell;
  timeoutMs?: number;
};

/**
 * Executes only the approved plan, one cell per transaction. Inside the transaction, under the
 * table lock and before any upload, the cell is planned again from the current catalogue and
 * library. An approved create never becomes a link (or anything else): any difference refuses the
 * cell and stops the run, and the transaction leaves no record of that cell. An upload that already
 * happened inside a refused cell is left unreferenced (see applyCell); none happens when the
 * difference is found by the check.
 */
export async function applyBoundCells(options: BoundApplyOptions): Promise<AppliedCell[]> {
  const { prisma, plans, expected, upload, boundIds = [], onResult } = options;
  const apply = options.apply ?? applyCell;
  const approved = new Map(expected.cells.map((cell) => [cell.ref, cell]));
  if (plans.length !== approved.size || plans.some((plan) => !approved.has(plan.ref))) {
    throw new ImportPlanError('The cells to apply are not the approved cells.');
  }
  const results: AppliedCell[] = [];
  for (const plan of plans) {
    const want = approved.get(plan.ref)!;
    const result = await prisma.$transaction(
      async (tx) => {
        const db = tx as unknown as PrismaClient;
        await db.$executeRawUnsafe(LOCK_SQL);
        const index = await loadCatalogIndex(db, boundIds);
        const product = planProduct(plan.cell, index);
        const stored = await storedPictures(db, [plan.ref]);
        const now = plannedCell({ ...plan, product }, stored, plan.replacement);
        for (const field of ['action', 'stored', 'images', 'replacement'] as const) {
          if (canonical(now[field]) !== canonical(want[field])) {
            throw new ImportPlanError(
              `${plan.ref}: ${field} differs from the approved plan right before the write; this cell was not written and the run stopped.`
            );
          }
        }
        const applied = await apply(db, { ...plan, product }, upload);
        if (!EXPECTED_RESULT[want.action.kind].includes(applied.product)) {
          throw new ImportPlanError(
            `${plan.ref}: the write gave «${applied.product}» instead of the approved ${want.action.kind}; this cell was rolled back and the run stopped.`
          );
        }
        return applied;
      },
      { timeout: options.timeoutMs ?? 120_000, maxWait: 30_000 }
    );
    results.push(result);
    onResult?.(result);
  }
  return results;
}
