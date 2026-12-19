// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKFLOW_PATH = join(process.cwd(), '.github/workflows/guest-cleanup.yml');

function readWorkflow(): string {
  return readFileSync(WORKFLOW_PATH, 'utf8');
}

function extractRunScript(yaml: string): string {
  const marker = '        run: |\n';
  const start = yaml.indexOf(marker);
  if (start === -1) {
    throw new Error('Missing run block in guest-cleanup workflow');
  }
  return yaml
    .slice(start + marker.length)
    .trimEnd()
    .replace(/^ {10}/gm, '');
}

describe('guest-cleanup workflow contract', () => {
  it('runs on an off-the-hour daily schedule and inputless workflow_dispatch on master only', () => {
    const yaml = readWorkflow();

    expect(yaml).toMatch(/^on:\n\s+schedule:\n\s+-\s+cron:\s*['"](\d+)\s+\d+\s+\*\s+\*\s+\*['"]/m);
    const cronMinute = yaml.match(/cron:\s*['"](\d+)\s+\d+\s+\*\s+\*\s+\*['"]/)?.[1];
    expect(cronMinute).toBeDefined();
    expect(Number(cronMinute)).toBeGreaterThan(0);

    expect(yaml).toMatch(/\n\s+workflow_dispatch:\s*\n/);
    expect(yaml).not.toMatch(/workflow_dispatch:\s*\n\s+inputs:/);
    expect(yaml).toMatch(/^permissions:\s*\n\s+contents:\s*read\b/m);
    expect(yaml).toMatch(/^concurrency:\s*\n\s+group:\s*\S+\n\s+cancel-in-progress:\s*false\b/m);
    expect(yaml).toMatch(
      /^\s+if:\s*(?:\$\{\{\s*)?github\.ref\s*==\s*'refs\/heads\/master'(?:\s*\}\})?\s*$/m
    );
  });

  it('uses only PROD_DATABASE_URL among secrets.* and passes vars.GUEST_CLEANUP_DELETE via env', () => {
    const yaml = readWorkflow();

    const secrets = [...yaml.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    expect(secrets).toEqual(['PROD_DATABASE_URL']);
    expect(yaml).toMatch(/DATABASE_URL:\s*\$\{\{\s*secrets\.PROD_DATABASE_URL\s*\}\}/);
    expect(yaml).toMatch(/GUEST_CLEANUP_DELETE:\s*\$\{\{\s*vars\.GUEST_CLEANUP_DELETE\s*\}\}/);

    const runScript = extractRunScript(yaml);
    expect(runScript).not.toContain('${{');
  });

  it('defaults to --dry-run unless GUEST_CLEANUP_DELETE is exactly "true", writes summary, and hides raw errors', () => {
    const yaml = readWorkflow();
    const script = extractRunScript(yaml);
    const work = mkdtempSync(join(tmpdir(), 'guest-cleanup-wf-'));

    try {
      const binDir = join(work, 'node_modules/.bin');
      const scriptsDir = join(work, 'scripts');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(scriptsDir, { recursive: true });
      writeFileSync(join(scriptsDir, 'guest-cleanup.ts'), '// stub\n');

      const tsxPath = join(binDir, 'tsx');
      const argvLog = join(work, 'argv.log');
      const summaryPath = join(work, 'step-summary.md');
      const scriptFile = join(work, 'run.sh');
      writeFileSync(scriptFile, script, { mode: 0o700 });

      writeFileSync(
        tsxPath,
        [
          '#!/bin/bash',
          'printf "%s\\n" "$*" > "$ARGV_LOG"',
          'if [ "${STUB_FAIL:-0}" = "1" ]; then',
          '  echo "FATAL: password auth failed for host db.internal.example:5432 ($DATABASE_URL)" >&2',
          '  echo "raw stdout secret-host.internal"',
          '  exit 1',
          'fi',
          'dry=false',
          'for arg in "$@"; do if [ "$arg" = "--dry-run" ]; then dry=true; fi; done',
          'echo "{\\"action\\":\\"guest-cleanup\\",\\"dryRun\\":${dry},\\"inactiveDays\\":30,\\"cutoff\\":\\"2026-11-13T00:00:00.000Z\\",\\"matchedCount\\":4,\\"deletedCount\\":0}"',
        ].join('\n')
      );
      chmodSync(tsxPath, 0o755);

      const runBash = (envOverrides: Record<string, string | undefined>) => {
        writeFileSync(argvLog, '');
        writeFileSync(summaryPath, '');
        return spawnSync('/bin/bash', [scriptFile], {
          cwd: work,
          env: {
            NODE_ENV: 'test',
            PATH: process.env.PATH,
            GITHUB_WORKSPACE: work,
            GITHUB_STEP_SUMMARY: summaryPath,
            ARGV_LOG: argvLog,
            DATABASE_URL:
              'postgresql://localhost:5432/guest_cleanup_fixture?secret=stub-secret-value',
            ...envOverrides,
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      };

      const missingSecret = runBash({ DATABASE_URL: '' });
      expect(missingSecret.status).toBe(1);
      expect(missingSecret.stdout.trim()).toBe('PROD_DATABASE_URL secret is required');

      for (const nonTrueValue of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
        const res = runBash({ GUEST_CLEANUP_DELETE: nonTrueValue });
        expect(res.status).toBe(0);
        expect(res.stdout).toContain('mode=dry-run');
        expect(res.stdout).toContain('"dryRun":true');
        expect(readFileSync(argvLog, 'utf8').trim()).toBe(
          `${join(work, 'scripts/guest-cleanup.ts')} --dry-run`
        );
        const summary = readFileSync(summaryPath, 'utf8');
        expect(summary).toContain('dry-run');
        expect(summary).toContain('"matchedCount":4');
        expect(summary).toContain('"deletedCount":0');
      }

      const deleteRun = runBash({ GUEST_CLEANUP_DELETE: 'true' });
      expect(deleteRun.status).toBe(0);
      expect(deleteRun.stdout).toContain('mode=delete');
      expect(deleteRun.stdout).toContain('"dryRun":false');
      expect(readFileSync(argvLog, 'utf8').trim()).toBe(join(work, 'scripts/guest-cleanup.ts'));
      expect(readFileSync(summaryPath, 'utf8')).toContain('delete');

      const failedRun = runBash({ GUEST_CLEANUP_DELETE: undefined, STUB_FAIL: '1' });
      expect(failedRun.status).toBe(1);
      expect(failedRun.stdout).toContain('mode=dry-run');
      expect(failedRun.stdout).toContain('guest cleanup failed');
      expect(failedRun.stdout).not.toContain('db.internal.example');
      expect(failedRun.stdout).not.toContain('stub-secret-value');
      expect(failedRun.stdout).not.toContain('guest_cleanup_fixture');
      expect(failedRun.stdout).not.toContain('secret-host.internal');
      expect(failedRun.stderr).toBe('');
      const failedSummary = readFileSync(summaryPath, 'utf8');
      expect(failedSummary).not.toContain('db.internal.example');
      expect(failedSummary).not.toContain('stub-secret-value');
      expect(failedSummary).not.toContain('guest_cleanup_fixture');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
