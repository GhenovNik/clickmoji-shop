// @vitest-environment node
import {
  ACCEPTANCE_CLI,
  IMPORT_CLI,
  TSX_CLI,
  batch014,
  batch015,
  fakeOkOcr,
  fsHooks,
  makeDir,
  runAcceptanceCli,
  runImportCli,
  sheet3x3,
  visibleEntries,
} from './emoji-acceptance-helpers';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACCEPT_COMMIT_PREFIX,
  ACCEPT_REPORT_PREFIX,
  ACCEPT_RUN_MARKER_FILE,
} from '../../src/lib/services/emoji-batch-import';
import { TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';
import { checkPicture } from './emoji-acceptance';
import { runAcceptance, type AcceptanceReport } from './emoji-acceptance-run';

describe('атомарная публикация пачек, откат при сбое, гонки и совместимость flat-dir', () => {
  it('регрессия: при EIO после .accept-commit настоящий CLI import preview во время сбоя видит пачку, fault не удаляет marker/пачку, а повтор восстанавливает JSON/HTML', async () => {
    const root = makeDir('emoji-postcommit-eio-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const importDuringFaultOut = join(root, 'import-during-fault');
    const importDuringFaultStatus = join(root, 'import-during-fault-status.json');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    const prevHtml = '<!doctype html><html><body>v1-html</body></html>\n';
    const prevReport = '{"version":1,"accepted":[]}\n';
    writeFileSync(htmlPath, prevHtml, { mode: 0o600 });
    writeFileSync(reportPath, prevReport, { mode: 0o600 });
    chmodSync(htmlPath, 0o600);
    chmodSync(reportPath, 0o600);

    // Preload lets `.accept-commit-*` and `index.html` rename succeed, spawns real `emoji-import.ts`
    // preview mid-fault (after marker is observable), and then throws EIO on `reportPath` rename.
    const preload = join(root, 'eio-after-marker.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(reportPath)}) {
    triggered = true;
    const res = spawnSync(
      process.execPath,
      [
        ${JSON.stringify(TSX_CLI)},
        ${JSON.stringify(IMPORT_CLI)},
        '--dir', ${JSON.stringify(acceptDir)},
        '--batch', 'text-011',
        '--out', ${JSON.stringify(importDuringFaultOut)},
      ],
      {
        cwd: ${JSON.stringify(TOOL_REPO_ROOT)},
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      }
    );
    fs.writeFileSync(
      ${JSON.stringify(importDuringFaultStatus)},
      JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr })
    );
    throw Object.assign(new Error('EIO: post-commit report rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const cliArgs = [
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
    const faultRun = spawnSync(
      process.execPath,
      ['--require', preload, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(faultRun.status).toBe(1);
    expect(faultRun.stderr).toContain('EIO');

    // Real CLI import preview executed AFTER `.accept-commit-*` and DURING the fault saw text-011.
    const duringFaultResult = JSON.parse(readFileSync(importDuringFaultStatus, 'utf8')) as {
      status: number;
      stdout: string;
      stderr: string;
    };
    expect(duringFaultResult.status, duringFaultResult.stderr).toBe(0);
    expect(duringFaultResult.stdout).not.toContain('Missing:');
    const duringFaultHtml = readFileSync(join(importDuringFaultOut, 'preview.html'), 'utf8');
    expect(duringFaultHtml).toContain('<td>text-011#1</td>');
    expect(duringFaultHtml).toContain('text-011-1-en.webp');

    // After the fault: commit marker and committed batch dir MUST NOT disappear; prior HTML/JSON stay consistent.
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);
    expect(readFileSync(join(acceptDir, 'text-011', 'text-011.png'))).toEqual(text011RuPng);
    expect(readFileSync(join(acceptDir, 'text-011', 'text-011-en.png'))).toEqual(text011EnPng);
    expect(readFileSync(htmlPath, 'utf8')).toBe(prevHtml);
    expect(readFileSync(reportPath, 'utf8')).toBe(prevReport);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(existsSync(join(root, '.report.json.lock'))).toBe(false);
    expect(existsSync(join(reviewDir, '.acceptance.lock'))).toBe(false);

    // Real CLI import preview after the fault STILL sees text-011.
    const importAfterFault = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-011',
      '--out',
      join(root, 'import-after-fault'),
    ]);
    expect(importAfterFault.status, importAfterFault.stderr).toBe(0);
    expect(importAfterFault.stdout).not.toContain('Missing:');
    expect(readFileSync(join(root, 'import-after-fault', 'preview.html'), 'utf8')).toContain(
      '<td>text-011#1</td>'
    );

    // Retry with the exact same CLI arguments recovers both JSON and HTML reports cleanly.
    const retryOk = runAcceptanceCli(cliArgs);
    expect(retryOk.status, retryOk.stderr).toBe(0);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    const recoveredJson = JSON.parse(readFileSync(reportPath, 'utf8'));
    expect(recoveredJson.accepted).toEqual(['text-011']);
    expect(recoveredJson.copied.sort()).toEqual([
      join(acceptDir, 'text-011', 'text-011-en.png'),
      join(acceptDir, 'text-011', 'text-011.png'),
    ]);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
    expect(existsSync(join(acceptDir, 'text-011', ACCEPT_RUN_MARKER_FILE))).toBe(false);
    expect(readFileSync(join(acceptDir, 'text-011', 'text-011.png'))).toEqual(text011RuPng);

    // Subsequent run refuses re-publishing the already-recovered batch.
    const retryAgain = runAcceptanceCli(cliArgs);
    expect(retryAgain.status).toBe(1);
    expect(retryAgain.stderr).toMatch(/уже есть в --accept-dir/);
  }, 180_000);

  it('регрессия: восстановление работает на путях по умолчанию, отказывает при других входах и не перетирает чужой отчёт', async () => {
    const root = makeDir('emoji-postcommit-guards-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const batch015Png = await sheet3x3([180, 110, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'batch-014.png'), batch014Png);
    writeFileSync(join(attempt, 'batch-015.png'), batch015Png);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Default `--review-dir` (`<dir>/acceptance-review`) and `--report` (`<dir>/acceptance-report.json`)
    // with EIO on HTML (the very first report write after `.accept-commit-*`).
    const defaultHtmlPath = join(attempt, 'acceptance-review', 'index.html');
    const defaultReportPath = join(attempt, 'acceptance-report.json');
    const defaultImportOut = join(root, 'import-default-fault');
    const defaultImportStatus = join(root, 'import-default-status.json');
    const defaultPreload = join(root, 'eio-default-html.cjs');
    writeFileSync(
      defaultPreload,
      `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(defaultHtmlPath)}) {
    triggered = true;
    const res = spawnSync(
      process.execPath,
      [
        ${JSON.stringify(TSX_CLI)},
        ${JSON.stringify(IMPORT_CLI)},
        '--dir', ${JSON.stringify(acceptDir)},
        '--batch', 'text-011',
        '--out', ${JSON.stringify(defaultImportOut)},
      ],
      {
        cwd: ${JSON.stringify(TOOL_REPO_ROOT)},
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      }
    );
    fs.writeFileSync(
      ${JSON.stringify(defaultImportStatus)},
      JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr })
    );
    throw Object.assign(new Error('EIO: default html rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const defaultArgs = [
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
    ];
    const defaultFault = spawnSync(
      process.execPath,
      ['--require', defaultPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...defaultArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(defaultFault.status).toBe(1);
    expect(defaultFault.stderr).toContain('EIO');

    const defaultDuring = JSON.parse(readFileSync(defaultImportStatus, 'utf8')) as {
      status: number;
      stdout: string;
      stderr: string;
    };
    expect(defaultDuring.status, defaultDuring.stderr).toBe(0);
    expect(defaultDuring.stdout).not.toContain('Missing:');
    expect(existsSync(defaultReportPath)).toBe(false);
    expect(existsSync(defaultHtmlPath)).toBe(false);
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);

    const defaultRetry = runAcceptanceCli(defaultArgs);
    expect(defaultRetry.status, defaultRetry.stderr).toBe(0);
    expect(JSON.parse(readFileSync(defaultReportPath, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(defaultHtmlPath, 'utf8')).toContain('text-011 — принято');

    // 2. Post-commit EIO on batch-015 with shared external report:
    // - Retry with different inputs (`attempt: 2`) must reject the existing batch.
    // - If another run (`batch-014`) meanwhile updates the shared report/HTML, retrying batch-015
    //   with the original inputs MUST NOT clobber `batch-014`'s report/HTML.
    const sharedReviewDir = join(root, 'shared-review');
    const sharedReportPath = join(root, 'shared-report.json');
    fsHooks.onRenameSync = (_from, to) => {
      if (to === sharedReportPath) {
        throw Object.assign(new Error('EIO: shared report failed'), { code: 'EIO' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015],
        batchIds: ['batch-015'],
        attempt: 1,
        acceptDir,
        reviewDir: sharedReviewDir,
        reportPath: sharedReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('EIO');
    fsHooks.onRenameSync = null;

    expect(visibleEntries(acceptDir)).toEqual(['batch-015', 'text-011']);
    expect(existsSync(sharedReportPath)).toBe(false);

    // Different inputs (`attempt: 2`) must not falsely recover batch-015.
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015],
        batchIds: ['batch-015'],
        attempt: 2,
        acceptDir,
        reviewDir: sharedReviewDir,
        reportPath: sharedReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/уже есть в --accept-dir/);

    // Another run (`batch-014`) writes its own report/HTML into the shared paths.
    const foreignRun = await runAcceptance({
      dir: attempt,
      manifest: [batch014, batch015],
      batchIds: ['batch-014'],
      attempt: 1,
      acceptDir,
      reviewDir: sharedReviewDir,
      reportPath: sharedReportPath,
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(foreignRun.accepted).toEqual(['batch-014']);
    const foreignJson = readFileSync(sharedReportPath, 'utf8');
    const foreignHtml = readFileSync(join(sharedReviewDir, 'index.html'), 'utf8');

    // Retrying `batch-015` with its original inputs must refuse to clobber `batch-014`'s report/HTML.
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015],
        batchIds: ['batch-015'],
        attempt: 1,
        acceptDir,
        reviewDir: sharedReviewDir,
        reportPath: sharedReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/уже изменён другим запуском/);

    expect(readFileSync(sharedReportPath, 'utf8')).toBe(foreignJson);
    expect(readFileSync(join(sharedReviewDir, 'index.html'), 'utf8')).toBe(foreignHtml);
    expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014Png);
    expect(readFileSync(join(acceptDir, 'batch-015', 'batch-015.png'))).toEqual(batch015Png);
  }, 180_000);

  it('CLI-регрессия: атомарное восстановление WebP (text-011 RU/EN) после EIO с 7-байтовым префиксом и защита от перезаписи чужих/битых файлов', async () => {
    const root = makeDir('emoji-webp-recovery-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const targetWebp = join(reviewDir, 'text-011-1.webp');
    const targetWebpEn = join(reviewDir, 'text-011-1-en.webp');
    mkdirSync(attempt, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Run 1: commit text-011 RU/EN and inject EIO on report.json rename so recovery record remains.
    const reportEioPreload = join(root, 'report-eio.cjs');
    writeFileSync(
      reportEioPreload,
      `const fs = require('node:fs');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(reportPath)}) {
    triggered = true;
    throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const cliArgs = [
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
    const run1 = spawnSync(
      process.execPath,
      ['--require', reportEioPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(run1.status, run1.stderr).toBe(1);
    expect(run1.stderr).toContain('EIO: report rename failed');
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(htmlPath)).toBe(false);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // Save the expected normalized WebP bytes and remove the preview file to trigger WebP recovery.
    const expectedWebp = readFileSync(targetWebp);
    const expectedWebpEn = readFileSync(targetWebpEn);
    expect((await checkPicture(expectedWebp)).reasons).toEqual([]);
    expect((await checkPicture(expectedWebpEn)).reasons).toEqual([]);
    rmSync(targetWebp);

    // 2. Run 2: during recovery, write a 7-byte prefix to the temp WebP file and fail with EIO.
    const webpPartialEioPreload = join(root, 'webp-partial-eio.cjs');
    writeFileSync(
      webpPartialEioPreload,
      `const fs = require('node:fs');
const path = require('node:path');
const origOpen = fs.openSync;
const origClose = fs.closeSync;
const origWrite = fs.writeFileSync;
const fdPaths = new Map();
let triggered = false;
fs.openSync = function(filePath, flags, mode) {
  const fd = origOpen.apply(this, arguments);
  if (typeof filePath === 'string') fdPaths.set(fd, filePath);
  return fd;
};
fs.closeSync = function(fd) {
  fdPaths.delete(fd);
  return origClose.apply(this, arguments);
};
fs.writeFileSync = function(file, data, options) {
  const target = typeof file === 'string' ? file : typeof file === 'number' ? fdPaths.get(file) : undefined;
  if (!triggered && target && path.basename(target).startsWith('.text-011-1.webp.tmp-')) {
    triggered = true;
    const prefix = Buffer.isBuffer(data) ? data.subarray(0, 7) : Buffer.from(String(data)).subarray(0, 7);
    origWrite.call(this, file, prefix, options);
    throw Object.assign(new Error('EIO: partial webp write'), { code: 'EIO' });
  }
  return origWrite.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const run2 = spawnSync(
      process.execPath,
      ['--require', webpPartialEioPreload, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(run2.status, run2.stderr).toBe(1);
    expect(run2.stderr).toContain('EIO: partial webp write');
    // Atomic temp publication must leave neither a 7-byte target file nor leftover temp files.
    expect(existsSync(targetWebp)).toBe(false);
    expect(readdirSync(reviewDir).filter((n) => n.startsWith('.text-011-1.webp.tmp-'))).toEqual([]);
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(htmlPath)).toBe(false);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // 3. Run 3: retrying after the second failure recovers valid decodable WebP and consistent reports.
    const run3 = runAcceptanceCli(cliArgs);
    expect(run3.status, run3.stderr).toBe(0);
    const recoveredWebp = readFileSync(targetWebp);
    expect(recoveredWebp).toEqual(expectedWebp);
    expect((await checkPicture(recoveredWebp)).reasons).toEqual([]);
    expect(readFileSync(targetWebpEn)).toEqual(expectedWebpEn);
    const recoveredReport = JSON.parse(readFileSync(reportPath, 'utf8')) as AcceptanceReport;
    expect(recoveredReport.accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011-1.webp');
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011-1-en.webp');
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      0
    );

    // 4. Separate run: if a 7-byte prefix or foreign file already exists at the preview path,
    // recovery must fail explicitly without clobbering it and preserve the recovery record.
    const root2 = makeDir('emoji-webp-foreign-guard-cli-');
    const attempt2 = join(root2, 'attempt');
    const acceptDir2 = join(root2, 'accept');
    const reviewDir2 = join(root2, 'review');
    const reportPath2 = join(root2, 'report.json');
    const htmlPath2 = join(reviewDir2, 'index.html');
    const targetWebp2 = join(reviewDir2, 'text-011-1.webp');
    mkdirSync(attempt2, { recursive: true });
    writeFileSync(join(attempt2, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt2, 'text-011-en.png'), text011EnPng);

    const reportEioPreload2 = join(root2, 'report-eio.cjs');
    writeFileSync(
      reportEioPreload2,
      `const fs = require('node:fs');
const origRename = fs.renameSync;
let triggered = false;
fs.renameSync = function(from, to) {
  if (!triggered && to === ${JSON.stringify(reportPath2)}) {
    triggered = true;
    throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );
    const cliArgs2 = [
      '--dir',
      attempt2,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir2,
      '--review-dir',
      reviewDir2,
      '--report',
      reportPath2,
    ];
    const seedFault = spawnSync(
      process.execPath,
      ['--require', reportEioPreload2, '--import', 'tsx', ACCEPTANCE_CLI, ...cliArgs2],
      { cwd: TOOL_REPO_ROOT, encoding: 'utf8', env: { ...process.env }, timeout: 120_000 }
    );
    expect(seedFault.status, seedFault.stderr).toBe(1);

    // 4a. Pre-existing 7-byte truncated prefix on disk must be rejected, keeping recovery record intact.
    const sevenBytes = expectedWebp.subarray(0, 7);
    writeFileSync(targetWebp2, sevenBytes);
    const rejectTruncated = runAcceptanceCli(cliArgs2);
    expect(rejectTruncated.status).toBe(1);
    expect(rejectTruncated.stderr).toMatch(/не совпадает с ожидаемым/i);
    expect(readFileSync(targetWebp2)).toEqual(sevenBytes);
    expect(existsSync(reportPath2)).toBe(false);
    expect(existsSync(htmlPath2)).toBe(false);
    expect(readdirSync(acceptDir2).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // 4b. Foreign file at preview path must not be overwritten, keeping recovery record intact.
    const foreignBytes = Buffer.from('foreign-preview-payload');
    writeFileSync(targetWebp2, foreignBytes);
    const rejectForeign = runAcceptanceCli(cliArgs2);
    expect(rejectForeign.status).toBe(1);
    expect(rejectForeign.stderr).toMatch(/не совпадает с ожидаемым/i);
    expect(readFileSync(targetWebp2)).toEqual(foreignBytes);
    expect(existsSync(reportPath2)).toBe(false);
    expect(existsSync(htmlPath2)).toBe(false);
    expect(readdirSync(acceptDir2).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      1
    );

    // 4c. Removing the foreign/corrupt file allows recovery and real import preview to succeed cleanly.
    rmSync(targetWebp2);
    const recoverFinal = runAcceptanceCli(cliArgs2);
    expect(recoverFinal.status, recoverFinal.stderr).toBe(0);
    expect(readFileSync(targetWebp2)).toEqual(expectedWebp);
    expect((await checkPicture(readFileSync(targetWebp2))).reasons).toEqual([]);
    expect(JSON.parse(readFileSync(reportPath2, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath2, 'utf8')).toContain('text-011 — принято');
    expect(readdirSync(acceptDir2).filter((n) => n.startsWith(ACCEPT_REPORT_PREFIX))).toHaveLength(
      0
    );

    const importOk = runImportCli([
      '--dir',
      acceptDir2,
      '--batch',
      'text-011',
      '--out',
      join(root2, 'import-preview'),
    ]);
    expect(importOk.status, importOk.stderr).toBe(0);
    expect(importOk.stdout).not.toContain('Missing:');
    expect(readFileSync(join(root2, 'import-preview', 'preview.html'), 'utf8')).toContain(
      '<td>text-011#1</td>'
    );
  }, 180_000);
});
