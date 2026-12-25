// @vitest-environment node
import {
  ACCEPTANCE_CLI,
  makeDir,
  runAcceptanceCli,
  runImportCli,
  writeTextBatch,
} from './emoji-acceptance-helpers';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACCEPT_COMMIT_PREFIX,
  ACCEPT_RUN_MARKER_FILE,
} from '../../src/lib/services/emoji-batch-import';
import { TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';

describe('атомарная публикация пачек, откат при сбое, гонки и совместимость flat-dir', () => {
  it('B1: SIGKILL до и после commit marker оставляет согласованные отчёт/импорт и безопасный повтор без порчи чужих пачек', async () => {
    const root = makeDir('emoji-b1-sigkill-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const text009Png = await writeTextBatch(attempt, 'text-009', [200, 40, 30]);
    const text010Png = await writeTextBatch(attempt, 'text-010', [180, 110, 30]);
    await writeTextBatch(attempt, 'text-011', [30, 90, 200]);

    // 1. Seed already-committed text-009 and an active sibling staging dir for text-010.
    const committedReport = runAcceptanceCli([
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-009',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ]);
    expect(committedReport.status, committedReport.stderr).toBe(0);
    const priorReportContent = readFileSync(reportPath, 'utf8');
    expect(JSON.parse(priorReportContent).accepted).toEqual(['text-009']);

    const siblingStage = join(acceptDir, '.accept-staging-text-010-active');
    mkdirSync(siblingStage, { recursive: true });
    writeFileSync(join(siblingStage, 'text-010.png'), text010Png);

    // 2. Kill CLI with SIGKILL right before `.accept-commit-*` rename (pre-commit window).
    const killBeforePreload = join(root, 'kill-before-marker.cjs');
    writeFileSync(
      killBeforePreload,
      `const fs = require('node:fs');
const { basename } = require('node:path');
const origRename = fs.renameSync;
fs.renameSync = function(from, to) {
  if (basename(to).startsWith('.accept-commit-')) process.kill(process.pid, 'SIGKILL');
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );
    const textArgs = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    const crashBefore = spawnSync(
      process.execPath,
      ['--require', killBeforePreload, '--import', 'tsx', ACCEPTANCE_CLI, ...textArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 60_000 }
    );
    expect(crashBefore.signal, crashBefore.stderr).toBe('SIGKILL');

    // Before commit marker: report must NOT declare text-011 copied/ready; prior report stays intact.
    expect(readFileSync(reportPath, 'utf8')).toBe(priorReportContent);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );

    // Import preview must NOT see uncommitted text-011, while committed text-009 stays readable.
    const importDuringCrash = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-009,text-011',
      '--out',
      join(root, 'import-after-precommit-kill'),
    ]);
    expect(importDuringCrash.status, importDuringCrash.stderr).toBe(0);
    expect(importDuringCrash.stdout).toContain('Missing: text-011');
    const crashPreviewHtml = readFileSync(
      join(root, 'import-after-precommit-kill', 'preview.html'),
      'utf8'
    );
    expect(crashPreviewHtml).toContain('<td>text-009#1</td>');
    expect(crashPreviewHtml).not.toContain('<td>text-011#1</td>');

    // Retrying the EXACT same CLI command recovers the incomplete attempt and succeeds cleanly.
    const retryOk = runAcceptanceCli(textArgs);
    expect(retryOk.status, retryOk.stderr).toBe(0);
    const afterRetryReport = JSON.parse(readFileSync(reportPath, 'utf8'));
    expect(afterRetryReport.accepted).toEqual(['text-011']);
    expect(afterRetryReport.copied.sort()).toEqual([
      join(acceptDir, 'text-011', 'text-011-en.png'),
      join(acceptDir, 'text-011', 'text-011.png'),
    ]);
    expect(readFileSync(join(acceptDir, 'text-009', 'text-009.png'))).toEqual(text009Png);
    expect(readFileSync(join(acceptDir, 'text-009', 'text-009-en.png'))).toEqual(text009Png);
    expect(readFileSync(join(siblingStage, 'text-010.png'))).toEqual(text010Png);

    const importAfterRetry = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-009,text-011',
      '--out',
      join(root, 'import-after-retry'),
    ]);
    expect(importAfterRetry.status, importAfterRetry.stderr).toBe(0);
    expect(importAfterRetry.stdout).not.toContain('Missing:');
    const okHtml = readFileSync(join(root, 'import-after-retry', 'preview.html'), 'utf8');
    expect(okHtml).toContain('<td>text-009#1</td>');
    expect(okHtml).toContain('<td>text-011#1</td>');

    // 3. Kill CLI with SIGKILL AFTER `.accept-commit-*` rename succeeds (on text-010).
    const killAfterPreload = join(root, 'kill-after-marker.cjs');
    writeFileSync(
      killAfterPreload,
      `const fs = require('node:fs');
const { basename } = require('node:path');
const origRename = fs.renameSync;
fs.renameSync = function(from, to) {
  const res = origRename.apply(this, arguments);
  if (basename(to).startsWith('.accept-commit-')) process.kill(process.pid, 'SIGKILL');
  return res;
};
require('node:module').syncBuiltinESMExports();
`
    );
    const text010Args = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-010',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      reviewDir,
      '--report',
      reportPath,
    ];
    const crashAfter = spawnSync(
      process.execPath,
      ['--require', killAfterPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...text010Args],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 60_000 }
    );
    expect(crashAfter.signal, crashAfter.stderr).toBe('SIGKILL');

    // Post-commit marker exists -> import sees text-010, retry with the same inputs safely
    // restores external JSON/HTML without overwriting committed text-010, and a subsequent
    // retry refuses re-publishing the already-recovered batch.
    const importAfterPostCommitKill = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-010',
      '--out',
      join(root, 'import-after-postcommit-kill'),
    ]);
    expect(importAfterPostCommitKill.status, importAfterPostCommitKill.stderr).toBe(0);
    expect(importAfterPostCommitKill.stdout).not.toContain('Missing:');
    expect(
      readFileSync(join(root, 'import-after-postcommit-kill', 'preview.html'), 'utf8')
    ).toContain('<td>text-010#1</td>');

    const retryCommitted = runAcceptanceCli(text010Args);
    expect(retryCommitted.status, retryCommitted.stderr).toBe(0);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-010']);
    expect(readFileSync(join(reviewDir, 'index.html'), 'utf8')).toContain('text-010 — принято');
    expect(existsSync(join(acceptDir, 'text-010', ACCEPT_RUN_MARKER_FILE))).toBe(false);
    expect(readFileSync(join(acceptDir, 'text-010', 'text-010.png'))).toEqual(text010Png);
    expect(readFileSync(join(acceptDir, 'text-010', 'text-010-en.png'))).toEqual(text010Png);

    const retryAlreadyRecovered = runAcceptanceCli(text010Args);
    expect(retryAlreadyRecovered.status).toBe(1);
    expect(retryAlreadyRecovered.stderr).toMatch(/уже есть в --accept-dir/);
    expect(readFileSync(join(acceptDir, 'text-010', 'text-010.png'))).toEqual(text010Png);
  }, 240_000);
});
