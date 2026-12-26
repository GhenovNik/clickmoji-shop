// @vitest-environment node
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGE_2039_CATEGORIES } from '../db-categories';
import { PlanChangedError, planSections, type CategoryRow } from './category-sections';
import { OperatorGuardError } from './category-sections-operator';
import {
  APPROVAL_FILE,
  applyRun,
  confirmRun,
  PREVIEW_FILE,
  previewRun,
  previewToShow,
  REPORT_FILE,
  targetIdOf,
  type SectionRunContext,
  type SectionRunDeps,
} from './category-sections-run';

const CATALOG: CategoryRow[] = Array.from({ length: 19 }, (_, i) => ({
  id: `c${i + 1}`,
  name: `Раздел ${i + 1}`,
  nameEn: `Section ${i + 1}`,
  nameEs: null,
  emoji: '📦',
  order: i + 1,
  isCustom: false,
  imageUrl: null,
}));
const PLAN = planSections(CATALOG, AGE_2039_CATEGORIES);
const PROD = targetIdOf('ep-a.eu-central-1.aws.neon.tech:5432/neondb');

let root: string;
let runDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'age-2039-run-'));
  runDir = join(root, 'categories-run.one');
  mkdirSync(runDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Substitutes for every production step; `apply` counts write attempts. */
function deps(overrides: Partial<SectionRunDeps> = {}) {
  const apply = vi.fn(async (hash: string) => {
    if (hash !== PLAN.planHash) throw new PlanChangedError(PLAN);
    return { plan: PLAN, created: 4, readback: true };
  });
  const value: SectionRunDeps = {
    priorWaves: () => [
      { label: 'first wave (594)', report: '/w2/report', sha256: 'w2' },
      { label: 'second wave (360)', report: '/w3/report', sha256: 'w3' },
    ],
    rollback: () => ({
      dump: '/run/rollback/x.dump',
      sha256: 'r1',
      createdAt: '2026-12-17T16:00:00Z',
    }),
    targetMatchesBackup: () => true,
    preview: async () => PLAN,
    apply,
    ...overrides,
  };
  return { value, apply: (overrides.apply as typeof apply | undefined) ?? apply };
}

const ctx = (over: Partial<SectionRunContext> = {}): SectionRunContext => ({
  target: 'production',
  targetId: PROD,
  runDir,
  ...over,
});

/** The CLI flow: the preview bytes are read once, shown, and the YES signs exactly those bytes. */
const confirmShown = (dir: string, answer: string) =>
  confirmRun(dir, answer, previewToShow(dir).bytes);

async function approvedRun(dir = runDir) {
  await previewRun(ctx({ runDir: dir }), deps().value);
  confirmShown(dir, 'YES');
}

describe('section run: positive path', () => {
  it('preview → YES → one write of the approved plan, with a report', async () => {
    await approvedRun();
    const preview = JSON.parse(readFileSync(join(runDir, PREVIEW_FILE), 'utf8'));
    expect(preview).toMatchObject({
      target: 'production',
      targetId: PROD,
      planHash: PLAN.planHash,
      rollbackSha256: 'r1',
      result: 'ok',
    });
    const d = deps();
    const { report } = await applyRun(ctx(), d.value);
    expect(d.apply).toHaveBeenCalledTimes(1);
    expect(d.apply).toHaveBeenCalledWith(PLAN.planHash);
    expect(report).toMatchObject({
      result: 'ok',
      created: 4,
      readback: true,
      runId: preview.runId,
    });
    expect(JSON.parse(readFileSync(join(runDir, REPORT_FILE), 'utf8')).result).toBe('ok');
  });

  it('a local copy needs the same preview and confirmation, but no production evidence', async () => {
    const local = ctx({ target: 'local-copy', targetId: targetIdOf('local:/s:5432/x') });
    const d = deps({ priorWaves: undefined, rollback: undefined, targetMatchesBackup: undefined });
    await expect(applyRun(local, d.value)).rejects.toThrow(/No approved preview/);
    await previewRun(local, d.value);
    confirmShown(runDir, 'YES');
    await applyRun(local, d.value);
    expect(d.apply).toHaveBeenCalledTimes(1);
  });
});

describe('section run: each missing proof refuses with no write', () => {
  it('no preview', async () => {
    const d = deps();
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/No approved preview/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('no confirmation, or an answer other than YES', async () => {
    await previewRun(ctx(), deps().value);
    const d = deps();
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/not confirmed/);
    expect(() => confirmShown(runDir, 'yes please')).toThrow(/Not confirmed/);
    writeFileSync(
      join(runDir, APPROVAL_FILE),
      JSON.stringify({ ...JSON.parse('{}'), answer: 'NO' })
    );
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/does not match/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('no rollback copy', async () => {
    await approvedRun();
    const d = deps({
      rollback: () => {
        throw new OperatorGuardError('No rollback copy: pinned dump is missing.');
      },
    });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/No rollback copy/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('no confirmed wave reports', async () => {
    await approvedRun();
    const d = deps({
      priorWaves: () => {
        throw new OperatorGuardError('second wave (360): no confirmed import report.');
      },
    });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/second wave/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('an address that is not the backup role database', async () => {
    await approvedRun();
    const d = deps({ targetMatchesBackup: () => false });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/backup role/);
    expect(d.apply).not.toHaveBeenCalled();
  });
});

describe('section run: proof for something else refuses with no write', () => {
  it('another target', async () => {
    await approvedRun();
    const d = deps();
    await expect(
      applyRun(ctx({ targetId: targetIdOf('ep-b.neon.tech:5432/neondb') }), d.value)
    ).rejects.toThrow(/another target/);
    await expect(applyRun(ctx({ target: 'local-copy' }), d.value)).rejects.toThrow(
      /another target/
    );
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('another run: preview and confirmation copied from a different run folder', async () => {
    await approvedRun();
    const other = join(root, 'categories-run.two');
    mkdirSync(other);
    cpSync(join(runDir, PREVIEW_FILE), join(other, PREVIEW_FILE));
    cpSync(join(runDir, APPROVAL_FILE), join(other, APPROVAL_FILE));
    const d = deps();
    await expect(applyRun(ctx({ runDir: other }), d.value)).rejects.toThrow(/another run/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('a confirmation of another run or of an edited preview', async () => {
    await approvedRun();
    const approval = JSON.parse(readFileSync(join(runDir, APPROVAL_FILE), 'utf8'));
    writeFileSync(join(runDir, APPROVAL_FILE), JSON.stringify({ ...approval, runId: 'other' }));
    const d = deps();
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/does not match/);
    writeFileSync(join(runDir, APPROVAL_FILE), JSON.stringify(approval));
    const preview = readFileSync(join(runDir, PREVIEW_FILE), 'utf8');
    writeFileSync(join(runDir, PREVIEW_FILE), preview.replace('"create": 4', '"create": 3'));
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/does not match/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('another rollback copy or changed wave reports since the preview', async () => {
    await approvedRun();
    const d = deps({
      rollback: () => ({ dump: '/x', sha256: 'r2', createdAt: '2026-12-17T16:00:00Z' }),
    });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/another rollback copy/);
    const e = deps({
      priorWaves: () => [{ label: 'first wave (594)', report: '/a', sha256: 'zz' }],
    });
    await expect(applyRun(ctx(), e.value)).rejects.toThrow(/changed since the preview/);
    expect(d.apply).not.toHaveBeenCalled();
    expect(e.apply).not.toHaveBeenCalled();
  });

  it('a plan that changed after the preview is refused by the write and reported', async () => {
    await approvedRun();
    const changed = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'late', name: 'Новое', nameEn: 'New', order: 20 }],
      AGE_2039_CATEGORIES
    );
    const d = deps({
      apply: vi.fn(async () => {
        throw new PlanChangedError(changed);
      }),
    });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/new preview/);
    expect(JSON.parse(readFileSync(join(runDir, REPORT_FILE), 'utf8'))).toMatchObject({
      result: 'plan-changed',
      created: 0,
    });
    // The run is spent: a retry needs a new run with a new preview.
    await expect(applyRun(ctx(), deps().value)).rejects.toThrow(/already applied/);
  });

  it('a conflicting preview cannot be confirmed and a run has only one preview', async () => {
    const conflicting = planSections(
      [...CATALOG, { ...CATALOG[0], id: 'x', name: 'Праздники', nameEn: 'Holidays', order: 5 }],
      AGE_2039_CATEGORIES
    );
    await previewRun(ctx(), deps({ preview: async () => conflicting }).value);
    expect(() => confirmShown(runDir, 'YES')).toThrow(/conflicts/);
    await expect(previewRun(ctx(), deps().value)).rejects.toThrow(/already has a preview/);
  });
});

describe('section run: the YES signs exactly the preview that was shown (KB#2899 blocker 1)', () => {
  it('a snapshot replaced between the prompt and the answer gets no approval, and the write refuses', async () => {
    await previewRun(ctx(), deps().value);
    // The operator is shown snapshot A ...
    const shown = previewToShow(runDir).bytes;
    // ... and before the answer another run rewrites the artifact with snapshot B (another plan).
    const other = planSections(
      CATALOG.map((row) => (row.order === 19 ? { ...row, order: 25 } : row)),
      AGE_2039_CATEGORIES
    );
    const b = {
      ...JSON.parse(shown.toString('utf8')),
      planHash: other.planHash,
      maxOtherOrder: 25,
    };
    writeFileSync(join(runDir, PREVIEW_FILE), JSON.stringify(b, null, 2) + '\n');

    expect(() => confirmRun(runDir, 'YES', shown)).toThrow(/changed after it was shown/);
    expect(existsSync(join(runDir, APPROVAL_FILE))).toBe(false);

    // No valid approval exists for snapshot B either: the write refuses before any database write.
    const d = deps({
      preview: async () => other,
      apply: vi.fn(async () => ({ plan: other, created: 4, readback: true })),
    });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/not confirmed/);
    expect(d.apply).not.toHaveBeenCalled();
  });

  it('an approval of snapshot A is not valid for snapshot B written after the YES', async () => {
    await approvedRun();
    const approval = readFileSync(join(runDir, APPROVAL_FILE), 'utf8');
    const a = JSON.parse(readFileSync(join(runDir, PREVIEW_FILE), 'utf8'));
    writeFileSync(join(runDir, PREVIEW_FILE), JSON.stringify({ ...a, createdAt: 'later' }));
    const d = deps();
    await expect(applyRun(ctx(), d.value)).rejects.toThrow(/does not match/);
    expect(d.apply).not.toHaveBeenCalled();
    expect(readFileSync(join(runDir, APPROVAL_FILE), 'utf8')).toBe(approval);
  });

  it('the unchanged shown snapshot is approved and the write still compares the plan under the lock', async () => {
    await approvedRun();
    const approval = JSON.parse(readFileSync(join(runDir, APPROVAL_FILE), 'utf8'));
    expect(approval.previewSha256).toMatch(/^[0-9a-f]{64}$/);
    // The catalogue changed after the approval: the hash check inside the write refuses.
    const d = deps({ apply: vi.fn(async () => Promise.reject(new PlanChangedError(PLAN))) });
    await expect(applyRun(ctx(), d.value)).rejects.toThrow();
    expect(d.apply).toHaveBeenCalledWith(PLAN.planHash);
    expect(JSON.parse(readFileSync(join(runDir, REPORT_FILE), 'utf8')).result).toBe('plan-changed');
  });
});
