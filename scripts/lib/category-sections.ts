import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

/**
 * Catalog sections added by an operator run (AGE-2039).
 *
 * Since AGE-2095 the approved Spanish name can be stored and checked on readback too.
 * Orders are not fixed: a plan places the sections, in definition order, right after the highest
 * order of every other category (max + 1 … max + n).
 */
export interface CategorySectionDefinition {
  name: string;
  nameEn: string;
  nameEs: string;
  emoji: string;
}

export interface CategoryRow {
  id: string;
  name: string;
  nameEn: string;
  nameEs: string | null;
  emoji: string;
  order: number;
  isCustom: boolean;
  imageUrl: string | null;
}

export type SectionStatus = 'create' | 'unchanged' | 'conflict';

export interface SectionPlanEntry {
  definition: CategorySectionDefinition;
  order: number;
  status: SectionStatus;
  reason?: string;
}

export interface SectionPlan {
  entries: SectionPlanEntry[];
  create: number;
  unchanged: number;
  conflicts: number;
  /** Highest `order` among categories that are not part of these definitions. */
  maxOtherOrder: number | null;
  /** SHA-256 of the exact plan; an apply writes only the plan with this hash. */
  planHash: string;
}

export class SectionConflictError extends Error {
  constructor(readonly plan: SectionPlan) {
    super(`Category sections have ${plan.conflicts} conflict(s); nothing was written.`);
    this.name = 'SectionConflictError';
  }
}

/** The plan under the table lock is not the approved one: a new preview is required. */
export class PlanChangedError extends Error {
  constructor(readonly plan: SectionPlan) {
    super(
      'The catalog changed since the approved preview; nothing was written. Run a new preview.'
    );
    this.name = 'PlanChangedError';
  }
}

export class SectionDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SectionDefinitionError';
  }
}

const fold = (value: string) => value.trim().toLocaleLowerCase('ru').replace(/ё/g, 'е');

export function validateDefinitions(definitions: readonly CategorySectionDefinition[]): void {
  if (definitions.length === 0) throw new SectionDefinitionError('No category sections defined.');
  const names = new Set<string>();
  const namesEn = new Set<string>();
  for (const { name, nameEn, nameEs, emoji } of definitions) {
    if (![name, nameEn, nameEs, emoji].every((value) => value.trim() === value && value !== '')) {
      throw new SectionDefinitionError('Every section needs trimmed RU, EN, ES names and an icon.');
    }
    if (names.has(fold(name)) || namesEn.has(fold(nameEn))) {
      throw new SectionDefinitionError('Section names must be unique.');
    }
    names.add(fold(name));
    namesEn.add(fold(nameEn));
  }
}

function sameSection(row: CategoryRow, definition: CategorySectionDefinition, order: number) {
  return (
    row.name === definition.name &&
    row.nameEn === definition.nameEn &&
    row.nameEs === definition.nameEs &&
    row.emoji === definition.emoji &&
    row.order === order &&
    row.isCustom === false &&
    row.imageUrl === null
  );
}

/** Stable digest of everything an apply would do (names, icon, order, status of each section). */
export function hashPlan(
  entries: readonly Omit<SectionPlanEntry, 'reason'>[],
  maxOtherOrder: number | null
): string {
  const canonical = JSON.stringify({
    maxOtherOrder,
    entries: entries.map(({ definition, order, status }) => [
      definition.name,
      definition.nameEn,
      definition.nameEs,
      definition.emoji,
      order,
      status,
    ]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Decides, without writing, what an apply would do. Sections go to max + 1 … max + n, where max is
 * the highest order of the other categories. A section already present with exactly the planned
 * fields is `unchanged`. Any other use of its name (also up to letter case or the e/yo spelling), English name or order is
 * a conflict, and then the whole set is refused.
 */
export function planSections(
  existing: readonly CategoryRow[],
  definitions: readonly CategorySectionDefinition[]
): SectionPlan {
  validateDefinitions(definitions);
  const definedNames = new Set(definitions.map((definition) => definition.name));
  const others = existing.filter((row) => !definedNames.has(row.name));
  const maxOtherOrder = others.length ? Math.max(...others.map((row) => row.order)) : null;

  const entries = definitions.map((definition, index): SectionPlanEntry => {
    const order = (maxOtherOrder ?? 0) + 1 + index;
    const conflict = (reason: string): SectionPlanEntry => ({
      definition,
      order,
      status: 'conflict',
      reason,
    });
    const sameName = existing.find((row) => row.name === definition.name);
    if (sameName) {
      return sameSection(sameName, definition, order)
        ? { definition, order, status: 'unchanged' }
        : conflict('name is taken by a category with different fields or order');
    }
    if (existing.some((row) => fold(row.name) === fold(definition.name))) {
      return conflict('name differs from an existing one only by case or ё');
    }
    if (existing.some((row) => row.order === order)) {
      return conflict('order is taken by another category');
    }
    if (existing.some((row) => fold(row.nameEn) === fold(definition.nameEn))) {
      return conflict('English name is taken by another category');
    }
    return { definition, order, status: 'create' };
  });

  const count = (status: SectionStatus) =>
    entries.filter((entry) => entry.status === status).length;
  return {
    entries,
    create: count('create'),
    unchanged: count('unchanged'),
    conflicts: count('conflict'),
    maxOtherOrder,
    planHash: hashPlan(entries, maxOtherOrder),
  };
}

type CategoryReader = Pick<PrismaClient, 'category'>;

export async function readCategories(db: CategoryReader): Promise<CategoryRow[]> {
  return db.category.findMany({
    select: {
      id: true,
      name: true,
      nameEn: true,
      nameEs: true,
      emoji: true,
      order: true,
      isCustom: true,
      imageUrl: true,
    },
    orderBy: { order: 'asc' },
  });
}

/** The subset of PrismaClient the section functions use, so tests can pass a substitute. */
export type SectionDb = Pick<PrismaClient, '$transaction'>;

/** Plans inside a read-only transaction, so a preview cannot write even by mistake. */
export async function previewSections(
  db: SectionDb,
  definitions: readonly CategorySectionDefinition[]
): Promise<SectionPlan> {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return planSections(await readCategories(tx), definitions);
  });
}

export interface ApplyResult {
  plan: SectionPlan;
  created: number;
  /** Rows read back inside the same transaction after the insert. */
  readback: boolean;
}

/**
 * Creates every missing section in one transaction or none, and only the approved plan. The table
 * lock keeps another writer from taking a name or an order between the plan and the insert. Under
 * the lock the plan is computed again; if its hash differs from `approvedPlanHash` (the catalog
 * changed since the preview) or it has conflicts, the transaction ends before any insert.
 */
export async function applySections(
  db: SectionDb,
  definitions: readonly CategorySectionDefinition[],
  approvedPlanHash: string
): Promise<ApplyResult> {
  if (!/^[0-9a-f]{64}$/.test(approvedPlanHash)) {
    throw new PlanChangedError(planSections([], definitions));
  }
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
    const plan = planSections(await readCategories(tx), definitions);
    if (plan.conflicts > 0) throw new SectionConflictError(plan);
    if (plan.planHash !== approvedPlanHash) throw new PlanChangedError(plan);
    const toCreate = plan.entries.filter((entry) => entry.status === 'create');
    for (const { definition, order } of toCreate) {
      await tx.category.create({
        data: {
          name: definition.name,
          nameEn: definition.nameEn,
          nameEs: definition.nameEs,
          emoji: definition.emoji,
          order,
          isCustom: false,
          imageUrl: null,
        },
      });
    }
    const after = planSections(await readCategories(tx), definitions);
    const readback =
      after.unchanged === definitions.length &&
      after.conflicts === 0 &&
      after.entries.every((entry, i) => entry.order === plan.entries[i].order);
    if (!readback) throw new Error('Category sections did not read back as planned.');
    return { plan, created: toCreate.length, readback };
  });
}

export function describePlan(plan: SectionPlan): string[] {
  const lines = plan.entries.map(({ definition, order, status, reason }) => {
    const { emoji, name, nameEn, nameEs } = definition;
    const suffix = reason ? ` (${reason})` : '';
    return `${status.padEnd(9)} ${emoji} ${name} / ${nameEn} / ${nameEs} · order ${order}${suffix}`;
  });
  lines.push(
    `Plan: create ${plan.create}, unchanged ${plan.unchanged}, conflicts ${plan.conflicts}; ` +
      `highest other order ${plan.maxOtherOrder ?? 'none'}.`
  );
  lines.push(`Plan hash: ${plan.planHash}`);
  return lines;
}

export function sectionsForReport(plan: SectionPlan) {
  return plan.entries.map(({ definition, order, status, reason }) => ({
    ...definition,
    order,
    status,
    ...(reason ? { reason } : {}),
  }));
}
