import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PlanChangedError,
  SectionConflictError,
  sectionsForReport,
  type ApplyResult,
  type SectionPlan,
} from './category-sections';
import {
  OperatorGuardError,
  type PriorWaveReceipt,
  type RollbackPoint,
} from './category-sections-operator';

/**
 * One operator run of the AGE-2039 section write lives in one folder:
 *   categories-preview.json   approved plan: target, run id, rollback copy, prior waves, plan hash
 *   categories-approval.json  operator confirmation bound to that preview (run id, its SHA-256)
 *   categories-report.json    result of the single apply of this run
 * The apply reads and checks all of it before it opens a write transaction; the write itself
 * compares the plan under the table lock with the approved hash (see applySections).
 */
export const PREVIEW_FILE = 'categories-preview.json';
export const APPROVAL_FILE = 'categories-approval.json';
export const REPORT_FILE = 'categories-report.json';

export type SectionTarget = 'production' | 'local-copy';

export interface SectionRunContext {
  target: SectionTarget;
  /** SHA-256 of the database identity (host, port, database); never the address itself. */
  targetId: string;
  runDir: string;
}

/** Substitutable steps, so the checks can be tested without any database. */
export interface SectionRunDeps {
  /** Production only: confirmed first (594) and second (361) wave reports. */
  priorWaves?: () => PriorWaveReceipt[];
  /** Production only: the pinned, SHA-256-checked rollback dump of this run. */
  rollback?: (runDir: string) => RollbackPoint;
  /** Production only: the address belongs to the database of the read-only backup role. */
  targetMatchesBackup?: () => boolean;
  preview: () => Promise<SectionPlan>;
  apply: (approvedPlanHash: string) => Promise<ApplyResult>;
}

export function targetIdOf(identity: string): string {
  return createHash('sha256').update(identity).digest('hex');
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const need: (test: unknown, message: string) => asserts test = (test, message) => {
  if (!test) throw new OperatorGuardError(message);
};

function writeNew(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

function runFolder(runDir: string): string {
  need(existsSync(runDir) && lstatSync(runDir).isDirectory(), 'Run folder is missing.');
  return realpathSync(runDir);
}

interface ProductionEvidence {
  rollbackSha256: string | null;
  priorWaves: { label: string; sha256: string }[];
}

function productionEvidence(ctx: SectionRunContext, deps: SectionRunDeps): ProductionEvidence {
  if (ctx.target !== 'production') return { rollbackSha256: null, priorWaves: [] };
  need(
    deps.priorWaves && deps.rollback && deps.targetMatchesBackup,
    'Production checks are missing.'
  );
  const priorWaves = deps.priorWaves().map(({ label, sha256 }) => ({ label, sha256 }));
  const rollback = deps.rollback(ctx.runDir);
  need(
    deps.targetMatchesBackup(),
    'The address does not match the endpoint and database of the verified backup role.'
  );
  return { rollbackSha256: rollback.sha256, priorWaves };
}

export interface PreviewRecord {
  kind: 'age-2039-categories-preview';
  target: SectionTarget;
  targetId: string;
  runDir: string;
  runId: string;
  rollbackSha256: string | null;
  priorWaves: { label: string; sha256: string }[];
  result: 'ok' | 'conflict';
  planHash: string;
  create: number;
  unchanged: number;
  conflicts: number;
  maxOtherOrder: number | null;
  sections: ReturnType<typeof sectionsForReport>;
  createdAt: string;
}

/** Read-only plan of this run; the record is the only thing a later apply may write. */
export async function previewRun(
  ctx: SectionRunContext,
  deps: SectionRunDeps
): Promise<{ plan: SectionPlan; record: PreviewRecord }> {
  const runDir = runFolder(ctx.runDir);
  need(!existsSync(join(runDir, PREVIEW_FILE)), 'This run already has a preview; start a new run.');
  const evidence = productionEvidence({ ...ctx, runDir }, deps);
  const plan = await deps.preview();
  const record: PreviewRecord = {
    kind: 'age-2039-categories-preview',
    target: ctx.target,
    targetId: ctx.targetId,
    runDir,
    runId: randomUUID(),
    ...evidence,
    result: plan.conflicts ? 'conflict' : 'ok',
    planHash: plan.planHash,
    create: plan.create,
    unchanged: plan.unchanged,
    conflicts: plan.conflicts,
    maxOtherOrder: plan.maxOtherOrder,
    sections: sectionsForReport(plan),
    createdAt: new Date().toISOString(),
  };
  writeNew(join(runDir, PREVIEW_FILE), record);
  return { plan, record };
}

function readPreview(runDir: string): { record: PreviewRecord; sha256: string } {
  const path = join(runDir, PREVIEW_FILE);
  need(existsSync(path) && lstatSync(path).isFile(), 'No approved preview in this run.');
  const bytes = readFileSync(path);
  try {
    return { record: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) };
  } catch {
    throw new OperatorGuardError('The preview of this run is not JSON.');
  }
}

/**
 * The preview of a run as the operator is about to see it: its exact bytes, read once. The prompt
 * shows these bytes, and the confirmation signs their SHA-256 (see confirmRun).
 */
export function previewToShow(runDir: string): { bytes: Buffer; record: PreviewRecord } {
  const path = join(runFolder(runDir), PREVIEW_FILE);
  need(existsSync(path) && lstatSync(path).isFile(), 'No approved preview in this run.');
  const bytes = readFileSync(path);
  try {
    return { bytes, record: JSON.parse(bytes.toString('utf8')) as PreviewRecord };
  } catch {
    throw new OperatorGuardError('The preview of this run is not JSON.');
  }
}

/**
 * Records the operator's YES for exactly the preview bytes that were shown. The file is not read
 * again to decide what was approved: if it no longer holds the shown bytes, nothing is approved,
 * and an approval of the shown snapshot can never be used for another one (applyRun compares the
 * approved SHA-256 with the preview it reads).
 */
export function confirmRun(runDir: string, answer: string, shown: Buffer) {
  const dir = runFolder(runDir);
  const shownSha256 = sha256(shown);
  let record: PreviewRecord;
  try {
    record = JSON.parse(shown.toString('utf8')) as PreviewRecord;
  } catch {
    throw new OperatorGuardError('The shown preview is not JSON.');
  }
  need(
    record.kind === 'age-2039-categories-preview' &&
      record.result === 'ok' &&
      record.conflicts === 0 &&
      /^[0-9a-f]{64}$/.test(record.planHash ?? ''),
    'The preview has conflicts; nothing to confirm.'
  );
  need(answer.trim() === 'YES', 'Not confirmed.');
  const { sha256: onDisk } = readPreview(dir);
  need(
    onDisk === shownSha256,
    'The preview changed after it was shown; nothing was approved. Start a new run.'
  );
  const approval = {
    kind: 'age-2039-categories-approval',
    runId: record.runId,
    planHash: record.planHash,
    previewSha256: shownSha256,
    answer: 'YES',
    confirmedAt: new Date().toISOString(),
  };
  writeNew(join(dir, APPROVAL_FILE), approval);
  return approval;
}

/**
 * The single write of a run. Before any database write it requires, for this exact target and run:
 * production evidence (prior waves, rollback copy, backup target), the preview, and the operator's
 * approval of that preview. The write compares the plan under the lock with the approved hash.
 */
export async function applyRun(ctx: SectionRunContext, deps: SectionRunDeps) {
  const runDir = runFolder(ctx.runDir);
  need(!existsSync(join(runDir, REPORT_FILE)), 'This run was already applied; start a new run.');
  const evidence = productionEvidence({ ...ctx, runDir }, deps);
  const { record, sha256: previewSha256 } = readPreview(runDir);
  need(
    record.kind === 'age-2039-categories-preview' &&
      record.target === ctx.target &&
      record.targetId === ctx.targetId,
    'The preview was made for another target.'
  );
  need(record.runDir === runDir, 'The preview belongs to another run.');
  need(
    record.rollbackSha256 === evidence.rollbackSha256,
    'The preview used another rollback copy.'
  );
  need(
    JSON.stringify(record.priorWaves) === JSON.stringify(evidence.priorWaves),
    'Prior wave reports changed since the preview.'
  );
  need(
    record.result === 'ok' && record.conflicts === 0 && /^[0-9a-f]{64}$/.test(record.planHash),
    'The preview is not an approvable plan.'
  );
  const approvalPath = join(runDir, APPROVAL_FILE);
  need(existsSync(approvalPath), 'The operator has not confirmed this preview.');
  let approval: Record<string, unknown>;
  try {
    approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  } catch {
    throw new OperatorGuardError('The confirmation of this run is not JSON.');
  }
  need(
    approval.answer === 'YES' &&
      approval.runId === record.runId &&
      approval.planHash === record.planHash &&
      approval.previewSha256 === previewSha256,
    'The confirmation does not match this preview.'
  );

  const header = {
    target: ctx.target,
    targetId: ctx.targetId,
    mode: 'apply',
    runId: record.runId,
    planHash: record.planHash,
    rollbackSha256: evidence.rollbackSha256,
  };
  const reportPath = join(runDir, REPORT_FILE);
  let result: ApplyResult;
  try {
    result = await deps.apply(record.planHash);
  } catch (error) {
    if (error instanceof PlanChangedError || error instanceof SectionConflictError) {
      writeNew(reportPath, {
        ...header,
        result: error instanceof PlanChangedError ? 'plan-changed' : 'conflict',
        created: 0,
        conflicts: error.plan.conflicts,
        readback: false,
        sections: sectionsForReport(error.plan),
      });
      throw new OperatorGuardError(error.message);
    }
    writeNew(reportPath, { ...header, result: 'FAILED', created: null, readback: false });
    throw error;
  }
  const report = {
    ...header,
    result: 'ok',
    created: result.created,
    unchanged: result.plan.unchanged,
    conflicts: 0,
    readback: result.readback,
    sections: sectionsForReport(result.plan),
  };
  writeNew(reportPath, report);
  return { result, report };
}
