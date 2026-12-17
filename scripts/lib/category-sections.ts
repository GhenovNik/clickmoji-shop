import type { PrismaClient } from '@prisma/client';

/**
 * Catalog sections added by an operator run (AGE-2039).
 *
 * `nameEs` is kept only here and in the import kit manifest: the `categories` table has no Spanish
 * column, and adding one is a separate migration task. It is never written to the database.
 */
export interface CategorySectionDefinition {
  name: string;
  nameEn: string;
  nameEs: string;
  emoji: string;
  order: number;
}

export interface CategoryRow {
  id: string;
  name: string;
  nameEn: string;
  emoji: string;
  order: number;
  isCustom: boolean;
  imageUrl: string | null;
}

export type SectionStatus = 'create' | 'unchanged' | 'conflict';

export interface SectionPlanEntry {
  definition: CategorySectionDefinition;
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
}

export class SectionConflictError extends Error {
  constructor(readonly plan: SectionPlan) {
    super(`Category sections have ${plan.conflicts} conflict(s); nothing was written.`);
    this.name = 'SectionConflictError';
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
  const orders = new Set<number>();
  for (const definition of definitions) {
    const { name, nameEn, nameEs, emoji, order } = definition;
    if (![name, nameEn, nameEs, emoji].every((value) => value.trim() === value && value !== '')) {
      throw new SectionDefinitionError('Every section needs trimmed RU, EN, ES names and an icon.');
    }
    if (!Number.isSafeInteger(order) || order < 1) {
      throw new SectionDefinitionError('Section order must be a positive integer.');
    }
    if (names.has(fold(name)) || namesEn.has(fold(nameEn)) || orders.has(order)) {
      throw new SectionDefinitionError('Section names and orders must be unique.');
    }
    names.add(fold(name));
    namesEn.add(fold(nameEn));
    orders.add(order);
  }
}

function sameSection(row: CategoryRow, definition: CategorySectionDefinition): boolean {
  return (
    row.name === definition.name &&
    row.nameEn === definition.nameEn &&
    row.emoji === definition.emoji &&
    row.order === definition.order &&
    row.isCustom === false &&
    row.imageUrl === null
  );
}

/**
 * Decides, without writing, what an apply would do. A section already present with exactly the
 * defined fields is `unchanged`. Any other use of its name, English name or order is a conflict, and
 * so is a new section whose order is not after every other category: the whole set is then refused.
 */
export function planSections(
  existing: readonly CategoryRow[],
  definitions: readonly CategorySectionDefinition[]
): SectionPlan {
  validateDefinitions(definitions);
  const definedNames = new Set(definitions.map((definition) => definition.name));
  const others = existing.filter((row) => !definedNames.has(row.name));
  const maxOtherOrder = others.length ? Math.max(...others.map((row) => row.order)) : null;

  const entries = definitions.map((definition): SectionPlanEntry => {
    const sameName = existing.find((row) => row.name === definition.name);
    if (sameName) {
      return sameSection(sameName, definition)
        ? { definition, status: 'unchanged' }
        : {
            definition,
            status: 'conflict',
            reason: 'name is taken by a category with different fields',
          };
    }
    const foldedName = fold(definition.name);
    if (existing.some((row) => fold(row.name) === foldedName)) {
      return {
        definition,
        status: 'conflict',
        reason: 'name differs from an existing one only by case or ё',
      };
    }
    if (existing.some((row) => row.order === definition.order)) {
      return { definition, status: 'conflict', reason: 'order is taken by another category' };
    }
    const foldedEn = fold(definition.nameEn);
    if (existing.some((row) => fold(row.nameEn) === foldedEn)) {
      return {
        definition,
        status: 'conflict',
        reason: 'English name is taken by another category',
      };
    }
    if (maxOtherOrder !== null && definition.order <= maxOtherOrder) {
      return { definition, status: 'conflict', reason: 'order is not after the current maximum' };
    }
    return { definition, status: 'create' };
  });

  const count = (status: SectionStatus) =>
    entries.filter((entry) => entry.status === status).length;
  return {
    entries,
    create: count('create'),
    unchanged: count('unchanged'),
    conflicts: count('conflict'),
    maxOtherOrder,
  };
}

type CategoryReader = Pick<PrismaClient, 'category'>;

export async function readCategories(db: CategoryReader): Promise<CategoryRow[]> {
  return db.category.findMany({
    select: {
      id: true,
      name: true,
      nameEn: true,
      emoji: true,
      order: true,
      isCustom: true,
      imageUrl: true,
    },
    orderBy: { order: 'asc' },
  });
}

/** Plans inside a read-only transaction, so a preview cannot write even by mistake. */
export async function previewSections(
  db: PrismaClient,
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
 * Creates every missing section in one transaction or none. The table lock keeps another writer
 * from taking a name or an order between the plan and the insert; unique constraints remain the
 * last guard. On any conflict the transaction is rolled back before an insert is attempted.
 */
export async function applySections(
  db: PrismaClient,
  definitions: readonly CategorySectionDefinition[]
): Promise<ApplyResult> {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE');
    const plan = planSections(await readCategories(tx), definitions);
    if (plan.conflicts > 0) throw new SectionConflictError(plan);
    const toCreate = plan.entries.filter((entry) => entry.status === 'create');
    for (const { definition } of toCreate) {
      await tx.category.create({
        data: {
          name: definition.name,
          nameEn: definition.nameEn,
          emoji: definition.emoji,
          order: definition.order,
          isCustom: false,
          imageUrl: null,
        },
      });
    }
    const after = planSections(await readCategories(tx), definitions);
    const readback = after.unchanged === definitions.length && after.conflicts === 0;
    if (!readback) throw new Error('Category sections did not read back as defined.');
    return { plan, created: toCreate.length, readback };
  });
}

export function describePlan(plan: SectionPlan): string[] {
  const lines = plan.entries.map(({ definition, status, reason }) => {
    const { emoji, name, nameEn, nameEs, order } = definition;
    const suffix = reason ? ` (${reason})` : '';
    return `${status.padEnd(9)} ${emoji} ${name} / ${nameEn} / ${nameEs} · order ${order}${suffix}`;
  });
  lines.push(
    `Plan: create ${plan.create}, unchanged ${plan.unchanged}, conflicts ${plan.conflicts}; ` +
      `highest other order ${plan.maxOtherOrder ?? 'none'}.`
  );
  return lines;
}

export function sectionsForReport(plan: SectionPlan) {
  return plan.entries.map(({ definition, status, reason }) => ({
    ...definition,
    status,
    ...(reason ? { reason } : {}),
  }));
}
