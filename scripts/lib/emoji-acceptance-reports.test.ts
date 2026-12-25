// @vitest-environment node
import {
  batch014,
  batch015,
  fakeOkOcr,
  fsHooks,
  makeDir,
  runAcceptanceCli,
  runImportCli,
  sheet3x3,
  text011,
  visibleEntries,
} from './emoji-acceptance-helpers';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACCEPT_COMMIT_PREFIX,
  ACCEPT_REPORT_PREFIX,
  ACCEPT_RUN_MARKER_FILE,
} from '../../src/lib/services/emoji-batch-import';
import type { CellRow } from './emoji-acceptance';
import { runAcceptance, type AcceptanceReport } from './emoji-acceptance-run';

describe('атомарная публикация пачек, откат при сбое, гонки и совместимость flat-dir', () => {
  it('сбой второго rename отчёта восстанавливает прежний HTML и права 0600, не откатывает зафиксированную пачку и чистит битый tmp', async () => {
    const root = makeDir('emoji-report-restore-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // Pre-existing v1 reports with restrictive 0600 permissions.
    const prevHtml = '<!doctype html><html><body>v1-html</body></html>\n';
    const prevReport = '{"version":1,"accepted":[]}\n';
    writeFileSync(htmlPath, prevHtml, { mode: 0o600 });
    writeFileSync(reportPath, prevReport, { mode: 0o600 });
    chmodSync(htmlPath, 0o600);
    chmodSync(reportPath, 0o600);

    // 1. Fail 2nd rename (reportPath) in publish mode while BOTH reports already exist.
    fsHooks.onRenameSync = (_oldPath, newPath) => {
      if (newPath === reportPath) {
        throw Object.assign(new Error('ENOSPC: report rename failed'), { code: 'ENOSPC' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        acceptDir,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onRenameSync = null;

    expect(readFileSync(htmlPath, 'utf8')).toBe(prevHtml);
    expect(readFileSync(reportPath, 'utf8')).toBe(prevReport);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    // `.accept-commit-*` was already observable before report rename failed -> never roll back.
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );

    // 2. Report-only mode: fail 2nd rename when --report points to an existing directory (EISDIR).
    const dirReportPath = join(root, 'report-as-dir');
    mkdirSync(dirReportPath);
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        reviewDir,
        reportPath: dirReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow();
    expect(readFileSync(htmlPath, 'utf8')).toBe(prevHtml);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);

    // 3. Post-creation write failure in writeAtomicTemp must unlink its partial temp file.
    fsHooks.onWriteFileSync = (filePath) => {
      if (filePath.includes('.report.json.tmp-')) {
        throw Object.assign(new Error('ENOSPC: partial write failed'), { code: 'ENOSPC' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onWriteFileSync = null;
    expect(readdirSync(root).filter((name) => name.startsWith('.report.json.tmp-'))).toEqual([]);

    // 4. Retry succeeds and preserves 0600 permissions on replaced reports.
    const okReport = await runAcceptance({
      dir: attempt,
      manifest: [text011],
      batchIds: ['text-011'],
      attempt: 1,
      acceptDir,
      reviewDir,
      reportPath,
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(okReport.accepted).toEqual(['text-011']);
    expect(statSync(htmlPath).mode & 0o777).toBe(0o600);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
  }, 60_000);

  it('импорт не видит опубликованную пачку до commit marker; сбой commit marker откатывает пачки и отчёты; actual CLI acceptance/import', async () => {
    const root = makeDir('emoji-commit-marker-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    mkdirSync(attempt, { recursive: true });

    const batch015Png = await sheet3x3([180, 110, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'batch-015.png'), batch015Png);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Mid-publish window: batch-015 has been renamed into acceptDir with `.accept-run`, BEFORE
    // `.accept-commit-<runId>` exists. Real emoji-import.ts CLI must NOT see batch-015, and when
    // commit marker rename fails, both batch-015/text-011 and the reports are rolled back cleanly.
    let importPreviewDuringUncommitted: ReturnType<typeof runImportCli> | undefined;
    fsHooks.onRenameSync = (_oldPath, newPath) => {
      if (newPath === join(acceptDir, 'text-011')) {
        importPreviewDuringUncommitted = runImportCli([
          '--dir',
          acceptDir,
          '--batch',
          'batch-015,text-011',
          '--out',
          join(root, 'import-uncommitted'),
        ]);
      }
      if (newPath.startsWith(join(acceptDir, ACCEPT_COMMIT_PREFIX))) {
        throw Object.assign(new Error('EIO: commit marker failed'), { code: 'EIO' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch015, text011],
        batchIds: ['batch-015', 'text-011'],
        attempt: 1,
        acceptDir,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('EIO');
    fsHooks.onRenameSync = null;

    expect(importPreviewDuringUncommitted?.status).toBe(0);
    expect(importPreviewDuringUncommitted?.stdout).toContain('Missing: batch-015, text-011');
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(join(reviewDir, 'index.html'))).toBe(false);
    expect(visibleEntries(acceptDir)).toEqual([]);

    // 2. Actual CLI acceptance (`scripts/emoji-acceptance.ts`) rejects nested review dir before writing,
    // then succeeds for text-011 and actual CLI import (`scripts/emoji-import.ts`) reads it cleanly.
    const cliRejected = runAcceptanceCli([
      '--dir',
      attempt,
      '--attempt',
      '1',
      '--batch',
      'text-011',
      '--accept-dir',
      acceptDir,
      '--review-dir',
      join(acceptDir, 'text-011', 'review'),
      '--report',
      reportPath,
    ]);
    expect(cliRejected.status).toBe(1);
    expect(existsSync(join(acceptDir, 'text-011'))).toBe(false);

    const cliOk = runAcceptanceCli([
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
    ]);
    expect(cliOk.status, cliOk.stderr).toBe(0);
    expect(existsSync(join(acceptDir, 'text-011', ACCEPT_RUN_MARKER_FILE))).toBe(false);
    expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
      1
    );

    const cliImport = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-011',
      '--out',
      join(root, 'import-after-cli'),
    ]);
    expect(cliImport.status, cliImport.stderr).toBe(0);
    expect(cliImport.stdout).not.toContain('Missing:');
    const cliHtml = readFileSync(join(root, 'import-after-cli', 'preview.html'), 'utf8');
    expect(cliHtml).toContain('<td>text-011#1</td>');
    expect(cliHtml).toContain('text-011-1-en.webp');
  }, 120_000);

  it('защищает активную чужую незафиксированную пачку и чистит все пачки упавшей multi-batch транзакции', async () => {
    const root = makeDir('emoji-orphan-scope-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const batch015Png = await sheet3x3([180, 110, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'batch-014.png'), batch014Png);
    writeFileSync(join(attempt, 'batch-015.png'), batch015Png);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // 1. Live sibling uncommitted batch-014 (with live PID lock) must NOT be deleted or overwritten.
    const liveRunId = `${process.pid}-999999999-live`;
    mkdirSync(join(acceptDir, 'batch-014'), { recursive: true });
    writeFileSync(join(acceptDir, 'batch-014', 'batch-014.png'), batch014Png);
    writeFileSync(join(acceptDir, 'batch-014', ACCEPT_RUN_MARKER_FILE), `${liveRunId}\n`);
    writeFileSync(
      join(acceptDir, `.accept-run-lock-${liveRunId}`),
      JSON.stringify({ pid: process.pid, runId: liveRunId }) + '\n'
    );

    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, batch015, text011],
        batchIds: ['batch-014'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review-live'),
        reportPath: join(root, 'report-live.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/выполняется другим процессом/);
    expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014Png);
    expect(existsSync(join(acceptDir, `.accept-run-lock-${liveRunId}`))).toBe(true);

    // 2. Dead multi-batch crash (batch-015 + text-011 with dead PID lock) is cleaned up cleanly when retrying batch-015.
    const deadRunId = '99999999-111111111-dead';
    mkdirSync(join(acceptDir, 'batch-015'), { recursive: true });
    writeFileSync(join(acceptDir, 'batch-015', 'batch-015.png'), batch015Png);
    writeFileSync(join(acceptDir, 'batch-015', ACCEPT_RUN_MARKER_FILE), `${deadRunId}\n`);
    mkdirSync(join(acceptDir, 'text-011'), { recursive: true });
    writeFileSync(join(acceptDir, 'text-011', 'text-011.png'), text011RuPng);
    writeFileSync(join(acceptDir, 'text-011', ACCEPT_RUN_MARKER_FILE), `${deadRunId}\n`);
    writeFileSync(
      join(acceptDir, `.accept-run-lock-${deadRunId}`),
      JSON.stringify({ pid: 99999999, runId: deadRunId }) + '\n'
    );

    const retry015 = await runAcceptance({
      dir: attempt,
      manifest: [batch014, batch015, text011],
      batchIds: ['batch-015'],
      attempt: 1,
      acceptDir,
      reviewDir: join(root, 'review-015'),
      reportPath: join(root, 'report-015.json'),
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(retry015.accepted).toEqual(['batch-015']);
    expect(existsSync(join(acceptDir, 'text-011'))).toBe(false);
    expect(existsSync(join(acceptDir, `.accept-run-lock-${deadRunId}`))).toBe(false);
    // Live sibling batch-014 remained untouched.
    expect(existsSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toBe(true);
    expect(existsSync(join(acceptDir, `.accept-run-lock-${liveRunId}`))).toBe(true);
  }, 60_000);

  it('игнорирует старые lock-файлы и не перезаписывает чужой HTML при откате', async () => {
    const root = makeDir('emoji-stale-lock-nonclobber-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // Legacy PID files do not participate in directory locking.
    writeFileSync(
      join(root, '.report.json.lock'),
      JSON.stringify({ pid: 99999999, runId: '99999999-1-stale' }) + '\n'
    );
    writeFileSync(
      join(reviewDir, '.acceptance.lock'),
      JSON.stringify({ pid: 99999999, runId: '99999999-1-stale' }) + '\n'
    );
    writeFileSync(htmlPath, 'initial-html');

    // 2. If another writer replaces htmlPath right before reportPath rename fails, rollback must NOT clobber it.
    let replacedHtml = false;
    fsHooks.onRenameSync = (_from, to) => {
      if (to === reportPath && !replacedHtml) {
        replacedHtml = true;
        fsHooks.onRenameSync = null;
        rmSync(htmlPath);
        writeFileSync(htmlPath, 'external-winner-html');
        throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [text011],
        batchIds: ['text-011'],
        attempt: 1,
        acceptDir,
        reviewDir,
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('EIO');
    fsHooks.onRenameSync = null;

    expect(readFileSync(htmlPath, 'utf8')).toBe('external-winner-html');
    expect(existsSync(join(root, '.report.json.lock'))).toBe(true);
    expect(existsSync(join(reviewDir, '.acceptance.lock'))).toBe(true);
  }, 60_000);

  // Linux may give a freed inode to the file that replaces it, so dev:ino alone does not prove that the
  // file is ours. A write in place keeps the inode on every system and sets that state up for certain.
  it.each([
    { name: 'прежний HTML был', initialHtml: 'initial-html', readFails: false },
    { name: 'прежнего HTML не было', initialHtml: undefined, readFails: false },
    { name: 'файл не читается', initialHtml: 'initial-html', readFails: true },
  ])(
    'откат не трогает чужой HTML с тем же inode и другим содержимым: $name',
    async ({ initialHtml, readFails }) => {
      const root = makeDir('emoji-same-inode-nonclobber-');
      const attempt = join(root, 'attempt');
      const reviewDir = join(root, 'review');
      const reportPath = join(root, 'report.json');
      const htmlPath = join(reviewDir, 'index.html');
      mkdirSync(attempt);
      mkdirSync(reviewDir);
      const sheet = await sheet3x3([30, 90, 200]);
      writeFileSync(join(attempt, 'text-011.png'), sheet);
      writeFileSync(join(attempt, 'text-011-en.png'), sheet);
      if (initialHtml !== undefined) writeFileSync(htmlPath, initialHtml);

      let ownInode: number | undefined;
      fsHooks.onRenameSync = (_from, to) => {
        if (to !== reportPath) return;
        ownInode = statSync(htmlPath).ino;
        writeFileSync(htmlPath, 'external-winner-html');
        if (readFails) {
          fsHooks.onOpenSync = (path) => {
            if (path === htmlPath) throw new Error('EACCES: html is unreadable');
          };
        }
        throw Object.assign(new Error('EIO: report rename failed'), { code: 'EIO' });
      };
      await expect(
        runAcceptance({
          dir: attempt,
          manifest: [text011],
          batchIds: ['text-011'],
          attempt: 1,
          acceptDir: join(root, 'accept'),
          reviewDir,
          reportPath,
          ocrName: 'fake',
          ocr: fakeOkOcr,
        })
      ).rejects.toThrow('EIO: report rename failed');
      fsHooks.onRenameSync = null;
      fsHooks.onOpenSync = null;

      expect(existsSync(htmlPath)).toBe(true);
      expect(readFileSync(htmlPath, 'utf8')).toBe('external-winner-html');
      expect(statSync(htmlPath).ino).toBe(ownInode);
      expect(readdirSync(reviewDir).filter((name) => name.includes('.tmp-'))).toEqual([]);
    },
    60_000
  );

  it('отклоняет поддельные поля восстановления и строит отчёты из проверенных строк', async () => {
    const root = makeDir('emoji-untrusted-pending-report-');
    const dir = join(root, 'input');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const outside = join(root, 'outside');
    mkdirSync(dir);
    mkdirSync(outside);
    const sheet = await sheet3x3([30, 90, 200]);
    writeFileSync(join(dir, 'text-011.png'), sheet);
    writeFileSync(join(dir, 'text-011-en.png'), sheet);
    const outsideMarker = join(outside, ACCEPT_RUN_MARKER_FILE);
    writeFileSync(outsideMarker, 'foreign-marker');

    const options = {
      dir,
      acceptDir,
      reviewDir,
      reportPath,
      attempt: 1,
      manifest: [text011],
      ocrName: 'fake',
      ocr: fakeOkOcr,
    };
    fsHooks.onRenameSync = (_from, to) => {
      if (to === reportPath) throw new Error('test: interrupted report publication');
    };
    await expect(runAcceptance(options)).rejects.toThrow('interrupted report publication');
    fsHooks.onRenameSync = null;

    const entries = readdirSync(acceptDir).filter((name) => name.startsWith(ACCEPT_REPORT_PREFIX));
    expect(entries).toHaveLength(1);
    const pendingPath = join(acceptDir, entries[0]);
    const original = readFileSync(pendingPath, 'utf8');
    const readRecord = () =>
      JSON.parse(original) as {
        runId: string;
        canonicalHtmlPath: string;
        htmlContent?: string;
        reportContent?: string;
        report: AcceptanceReport;
      };
    const mutations: ((record: ReturnType<typeof readRecord>) => void)[] = [
      (record) => {
        record.runId = 'other-run';
      },
      (record) => {
        record.canonicalHtmlPath = join(outside, 'index.html');
      },
      (record) => {
        record.report.accepted.push('../outside');
      },
      (record) => {
        record.report.copied[0] = join(outside, 'text-011.png');
      },
      (record) => {
        record.report.batches[0].rows[0].cell = 9999;
      },
      (record) => {
        record.report.batches[0].rows[0].bytes = '<script>injected()</script>' as unknown as number;
      },
      (record) => {
        record.report.batches[0].rows[0].reasons = ['constructor' as CellRow['reasons'][number]];
      },
    ];
    for (const mutate of mutations) {
      const forged = readRecord();
      mutate(forged);
      writeFileSync(pendingPath, JSON.stringify(forged));
      await expect(runAcceptance(options)).rejects.toThrow(/некорректная запись восстановления/i);
      expect(readFileSync(outsideMarker, 'utf8')).toBe('foreign-marker');
      expect(existsSync(join(outside, 'index.html'))).toBe(false);
      expect(existsSync(reportPath)).toBe(false);
      expect(existsSync(htmlPath)).toBe(false);
    }

    const record = readRecord();
    record.htmlContent = '<script>injected()</script>';
    record.reportContent = '{"injected":true}';
    writeFileSync(pendingPath, JSON.stringify(record));

    const acceptedSheet = join(acceptDir, 'text-011', 'text-011.png');
    rmSync(acceptedSheet);
    symlinkSync(join(dir, 'text-011.png'), acceptedSheet);
    await expect(runAcceptance(options)).rejects.toThrow(/конфликт выходного пути/i);
    rmSync(acceptedSheet);
    writeFileSync(acceptedSheet, Buffer.from('replaced sheet'));
    await expect(runAcceptance(options)).rejects.toThrow(/файл зафиксированной пачки.*изменён/i);
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(htmlPath)).toBe(false);
    writeFileSync(acceptedSheet, sheet);

    expect(await runAcceptance(options)).toEqual(record.report);
    expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toEqual(record.report);
    const html = readFileSync(htmlPath, 'utf8');
    expect(html).toContain('text-011 — принято');
    expect(html).not.toContain('injected');
    expect(existsSync(pendingPath)).toBe(false);
  }, 60_000);
});
