// @vitest-environment node
import {
  batch014,
  batch015,
  colouredObject,
  fakeOkOcr,
  fsHooks,
  makeDir,
  runImportCli,
  sheet3x3,
  text011,
  toWebp,
  visibleEntries,
} from './emoji-acceptance-helpers';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACCEPT_COMMIT_PREFIX,
  type ManifestBatch,
} from '../../src/lib/services/emoji-batch-import';
import { runAcceptance } from './emoji-acceptance-run';

describe('атомарная публикация пачек, откат при сбое, гонки и совместимость flat-dir', () => {
  it.each(['write', 'rename'] as const)(
    'отказ %s второй записи (ENOSPC) не оставляет частичной пачки и ложного copied; повтор успешен',
    async (faultPhase) => {
      const root = makeDir('emoji-atomic-enospc-');
      const attempt1 = join(root, 'attempt1');
      const attempt2 = join(root, 'attempt2');
      const acceptDir = join(root, 'accept');
      mkdirSync(attempt1, { recursive: true });
      mkdirSync(attempt2, { recursive: true });

      const batch014Png = await sheet3x3([200, 40, 30]);
      const batch015Png = await sheet3x3([180, 110, 30]);
      const text011RuPng = await sheet3x3([30, 90, 200]);
      const text011EnPng = await sheet3x3([30, 160, 60]);
      writeFileSync(join(attempt1, 'batch-014.png'), batch014Png);
      writeFileSync(join(attempt2, 'batch-015.png'), batch015Png);
      writeFileSync(join(attempt2, 'text-011.png'), text011RuPng);
      writeFileSync(join(attempt2, 'text-011-en.png'), text011EnPng);

      // Previously accepted batch must survive a failed publication of subsequent batches.
      const firstReport = await runAcceptance({
        dir: attempt1,
        manifest: [batch014, batch015, text011],
        batchIds: ['batch-014'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review1'),
        reportPath: join(root, 'report1.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      });
      expect(firstReport.accepted).toEqual(['batch-014']);
      expect(visibleEntries(acceptDir)).toEqual(['batch-014']);
      expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
        1
      );

      // Inject ENOSPC on the 2nd image write in staging or 2nd batch directory rename inside acceptDir.
      let seenImageWrites = 0;
      let seenDirRenames = 0;
      const enospc = Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
      });
      if (faultPhase === 'write') {
        fsHooks.onWriteFileSync = (filePath) => {
          if (filePath.startsWith(acceptDir) && /\.(png|jpg|jpeg|webp)$/i.test(filePath)) {
            seenImageWrites++;
            if (seenImageWrites === 2) throw enospc;
          }
        };
      } else {
        fsHooks.onRenameSync = (_oldPath, newPath) => {
          if (newPath === join(acceptDir, 'batch-015') || newPath === join(acceptDir, 'text-011')) {
            seenDirRenames++;
            if (seenDirRenames === 2) throw enospc;
          }
        };
      }

      const failedReportPath = join(root, 'report2.json');
      await expect(
        runAcceptance({
          dir: attempt2,
          manifest: [batch014, batch015, text011],
          batchIds: faultPhase === 'write' ? ['text-011'] : ['batch-015', 'text-011'],
          attempt: 2,
          acceptDir,
          reviewDir: join(root, 'review2'),
          reportPath: failedReportPath,
          ocrName: 'fake',
          ocr: fakeOkOcr,
        })
      ).rejects.toThrow('ENOSPC');

      fsHooks.onWriteFileSync = null;
      fsHooks.onRenameSync = null;

      // No false copied report, no partial batch, no leftover staging, previous batch intact.
      expect(existsSync(failedReportPath)).toBe(false);
      expect(visibleEntries(acceptDir)).toEqual(['batch-014']);
      expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
        1
      );
      expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014Png);

      // Actual emoji-import.ts read path must NOT see text-011, while batch-014 stays importable.
      const importDuringFailure = runImportCli([
        '--dir',
        acceptDir,
        '--batch',
        'batch-014,text-011',
        '--out',
        join(root, 'import-preview-failed'),
      ]);
      expect(importDuringFailure.status, importDuringFailure.stderr).toBe(0);
      expect(importDuringFailure.stdout).toContain('Missing: text-011');
      const failedPreviewHtml = readFileSync(
        join(root, 'import-preview-failed', 'preview.html'),
        'utf8'
      );
      expect(failedPreviewHtml).toContain('<td>batch-014#1</td>');
      expect(failedPreviewHtml).toContain('Нет файлов: text-011.');
      expect(failedPreviewHtml).not.toContain('<td>text-011#1</td>');
      expect(failedPreviewHtml).not.toContain('text-011-1.webp');

      // Retry succeeds and publishes both RU and EN cleanly inside <acceptDir>/text-011/.
      const retryReportPath = join(root, 'report2-retry.json');
      const retryReport = await runAcceptance({
        dir: attempt2,
        manifest: [batch014, batch015, text011],
        batchIds: ['text-011'],
        attempt: 2,
        acceptDir,
        reviewDir: join(root, 'review2-retry'),
        reportPath: retryReportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      });
      expect(retryReport.accepted).toEqual(['text-011']);
      expect(retryReport.copied.sort()).toEqual([
        join(acceptDir, 'text-011', 'text-011-en.png'),
        join(acceptDir, 'text-011', 'text-011.png'),
      ]);
      const diskReport = JSON.parse(readFileSync(retryReportPath, 'utf8'));
      expect(diskReport.copied.sort()).toEqual(retryReport.copied.sort());
      expect(visibleEntries(acceptDir)).toEqual(['batch-014', 'text-011']);
      expect(readdirSync(acceptDir).filter((n) => n.startsWith(ACCEPT_COMMIT_PREFIX))).toHaveLength(
        2
      );
      expect(readFileSync(join(acceptDir, 'text-011', 'text-011.png'))).toEqual(text011RuPng);
      expect(readFileSync(join(acceptDir, 'text-011', 'text-011-en.png'))).toEqual(text011EnPng);

      const importAfterRetry = runImportCli([
        '--dir',
        acceptDir,
        '--batch',
        'batch-014,text-011',
        '--out',
        join(root, 'import-preview-ok'),
      ]);
      expect(importAfterRetry.status, importAfterRetry.stderr).toBe(0);
      expect(importAfterRetry.stdout).not.toContain('Missing:');
      const okPreviewHtml = readFileSync(join(root, 'import-preview-ok', 'preview.html'), 'utf8');
      expect(okPreviewHtml).toContain('<td>batch-014#1</td>');
      expect(okPreviewHtml).toContain('<td>text-011#1</td>');
      expect(okPreviewHtml).toContain('text-011-1.webp');
      expect(okPreviewHtml).toContain('text-011-1-en.webp');
    },
    120_000
  );

  it('импорт не видит пачку во время публикации (staging, async-обход и сбой записи отчёта)', async () => {
    const root = makeDir('emoji-import-isolation-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attempt, 'text-011.png'), text011RuPng);
    writeFileSync(join(attempt, 'text-011-en.png'), text011EnPng);

    // Completed batch-014 dir + active staging dir for text-011 (RU written, EN not yet finished).
    mkdirSync(join(acceptDir, 'batch-014'));
    writeFileSync(join(acceptDir, 'batch-014', 'batch-014.png'), batch014Png);
    const activeStage = join(acceptDir, '.accept-staging-text-011-inflight');
    mkdirSync(activeStage, { recursive: true });
    writeFileSync(join(activeStage, 'text-011.png'), text011RuPng);

    // Real CLI import must ignore staging dirs even when scanning asynchronously across batches.
    const importDuringStaging = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'batch-014,text-011',
      '--out',
      join(root, 'import-staging'),
    ]);
    expect(importDuringStaging.status, importDuringStaging.stderr).toBe(0);
    expect(importDuringStaging.stdout).toContain('Missing: text-011');
    const stagingHtml = readFileSync(join(root, 'import-staging', 'preview.html'), 'utf8');
    expect(stagingHtml).toContain('<td>batch-014#1</td>');
    expect(stagingHtml).toContain('Нет файлов: text-011.');
    expect(stagingHtml).not.toContain('<td>text-011#1</td>');

    // A failure while writing the report temp file must fail BEFORE renaming text-011 into place,
    // so text-011 never becomes transiently visible before rollback.
    let sawTargetDirDuringReportWrite = false;
    const reportPath = join(root, 'report-fail.json');
    fsHooks.onWriteFileSync = (filePath) => {
      if (filePath.includes('.report-fail.json.tmp-')) {
        sawTargetDirDuringReportWrite = existsSync(join(acceptDir, 'text-011'));
        throw Object.assign(new Error('ENOSPC: report write failed'), { code: 'ENOSPC' });
      }
    };
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: [batch014, text011],
        batchIds: ['text-011'],
        attempt: 2,
        acceptDir,
        reviewDir: join(root, 'review-report-fail'),
        reportPath,
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onWriteFileSync = null;

    expect(sawTargetDirDuringReportWrite).toBe(false);
    expect(existsSync(join(acceptDir, 'text-011'))).toBe(false);
    // Sibling staging dir from another process must remain untouched by this rollback.
    expect(existsSync(join(activeStage, 'text-011.png'))).toBe(true);
  }, 120_000);

  it('параллельный publisher не уничтожает данные предшественника (ни активный staging, ни готовую пачку)', async () => {
    const root = makeDir('emoji-parallel-publishers-');
    const attemptA = join(root, 'attempt-a');
    const attemptB = join(root, 'attempt-b');
    const acceptDir = join(root, 'accept');
    mkdirSync(attemptA, { recursive: true });
    mkdirSync(attemptB, { recursive: true });
    mkdirSync(acceptDir, { recursive: true });

    const batch014PngA = await sheet3x3([200, 40, 30]);
    const batch014PngB = await sheet3x3([190, 60, 40]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);
    writeFileSync(join(attemptA, 'batch-014.png'), batch014PngA);
    writeFileSync(join(attemptB, 'batch-014.png'), batch014PngB);
    writeFileSync(join(attemptB, 'text-011.png'), text011RuPng);
    writeFileSync(join(attemptB, 'text-011-en.png'), text011EnPng);

    // 1. Simulate Publisher A actively staging batch-015 while Publisher B fails on text-011:
    // Publisher B must NOT roll back or delete Publisher A's staging dir or completed batch-014.
    const siblingStage = join(acceptDir, '.accept-staging-batch-015-pubA');
    mkdirSync(siblingStage, { recursive: true });
    writeFileSync(join(siblingStage, 'batch-015.png'), batch014PngA);

    let writesB = 0;
    fsHooks.onWriteFileSync = (filePath) => {
      if (filePath.startsWith(acceptDir) && filePath.includes('text-011')) {
        writesB++;
        if (writesB === 2) {
          throw Object.assign(new Error('ENOSPC: publisher B write failed'), { code: 'ENOSPC' });
        }
      }
    };
    await expect(
      runAcceptance({
        dir: attemptB,
        manifest: [batch014, text011],
        batchIds: ['text-011'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review-b-fail'),
        reportPath: join(root, 'report-b-fail.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow('ENOSPC');
    fsHooks.onWriteFileSync = null;

    expect(existsSync(join(siblingStage, 'batch-015.png'))).toBe(true);
    expect(readdirSync(acceptDir)).toEqual(['.accept-staging-batch-015-pubA']);

    // 2. Simulate two publishers racing on the SAME batch-014:
    // Publisher B passes the pre-check, and while Publisher B is staging batch-014, Publisher A
    // finishes publishing acceptDir/batch-014/batch-014.png first. Publisher B must fail without
    // overwriting or deleting Publisher A's batch-014 directory.
    let publisherAPublished = false;
    fsHooks.onWriteFileSync = (filePath) => {
      if (
        !publisherAPublished &&
        filePath.startsWith(join(acceptDir, '.accept-staging-batch-014-')) &&
        filePath.endsWith('batch-014.png')
      ) {
        publisherAPublished = true;
        mkdirSync(join(acceptDir, 'batch-014'));
        writeFileSync(join(acceptDir, 'batch-014', 'batch-014.png'), batch014PngA);
      }
    };
    await expect(
      runAcceptance({
        dir: attemptB,
        manifest: [batch014, text011],
        batchIds: ['batch-014'],
        attempt: 1,
        acceptDir,
        reviewDir: join(root, 'review-race-same'),
        reportPath: join(root, 'report-race-same.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/уже есть в --accept-dir/);
    fsHooks.onWriteFileSync = null;

    expect(readFileSync(join(acceptDir, 'batch-014', 'batch-014.png'))).toEqual(batch014PngA);
    expect(existsSync(join(siblingStage, 'batch-015.png'))).toBe(true);
    // Publisher B cleaned up only its own staging dir, leaving no batch-014 staging remnants.
    expect(
      readdirSync(acceptDir).filter((name) => name.startsWith('.accept-staging-batch-014-'))
    ).toEqual([]);
  }, 60_000);

  it('старые плоские пачки читаются, а неполная плоская text-пачка без EN отклоняется', async () => {
    const root = makeDir('emoji-legacy-flat-');
    const legacyDir = join(root, 'legacy-flat');
    const mixedDir = join(root, 'mixed');
    const orphanDir = join(root, 'orphan-ru');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(join(mixedDir, 'text-011'), { recursive: true });
    mkdirSync(orphanDir, { recursive: true });

    const batch014Png = await sheet3x3([200, 40, 30]);
    const text011RuPng = await sheet3x3([30, 90, 200]);
    const text011EnPng = await sheet3x3([30, 160, 60]);

    // Pure legacy flat-dir layout.
    writeFileSync(join(legacyDir, 'batch-014.png'), batch014Png);
    writeFileSync(join(legacyDir, 'text-011.png'), text011RuPng);
    writeFileSync(join(legacyDir, 'text-011-en.png'), text011EnPng);

    const importFlat = runImportCli([
      '--dir',
      legacyDir,
      '--batch',
      'batch-014,text-011',
      '--out',
      join(root, 'import-flat'),
    ]);
    expect(importFlat.status, importFlat.stderr).toBe(0);
    expect(importFlat.stdout).not.toContain('Missing:');
    const flatHtml = readFileSync(join(root, 'import-flat', 'preview.html'), 'utf8');
    expect(flatHtml).toContain('<td>batch-014#1</td>');
    expect(flatHtml).toContain('<td>text-011#1</td>');
    expect(flatHtml).toContain('text-011-1.webp');
    expect(flatHtml).toContain('text-011-1-en.webp');

    // Mixed layout: old flat batch-014 alongside new per-batch subdir text-011.
    writeFileSync(join(mixedDir, 'batch-014.png'), batch014Png);
    writeFileSync(join(mixedDir, 'text-011', 'text-011.png'), text011RuPng);
    writeFileSync(join(mixedDir, 'text-011', 'text-011-en.png'), text011EnPng);

    const importMixed = runImportCli([
      '--dir',
      mixedDir,
      '--batch',
      'batch-014,text-011',
      '--out',
      join(root, 'import-mixed'),
    ]);
    expect(importMixed.status, importMixed.stderr).toBe(0);
    expect(importMixed.stdout).not.toContain('Missing:');
    const mixedHtml = readFileSync(join(root, 'import-mixed', 'preview.html'), 'utf8');
    expect(mixedHtml).toContain('<td>batch-014#1</td>');
    expect(mixedHtml).toContain('<td>text-011#1</td>');

    // Legacy flat RU-only orphan must still be rejected by hasCompleteBatchFiles.
    writeFileSync(join(orphanDir, 'text-011.png'), text011RuPng);
    const importOrphanRu = runImportCli([
      '--dir',
      orphanDir,
      '--batch',
      'text-011',
      '--out',
      join(root, 'import-orphan'),
    ]);
    expect(importOrphanRu.status, importOrphanRu.stderr).toBe(0);
    expect(importOrphanRu.stdout).toContain('Missing: text-011');
    const orphanHtml = readFileSync(join(root, 'import-orphan', 'preview.html'), 'utf8');
    expect(orphanHtml).toContain('Нет файлов: text-011.');
    expect(orphanHtml).not.toContain('<td>text-011#1</td>');
    expect(orphanHtml).not.toContain('text-011-1.webp');
  }, 120_000);

  it('отклоняет перезапись nested batch source и outputs внутри source/готовых/резервных batch dirs в каждом режиме', async () => {
    const root = makeDir('emoji-nested-collision-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const nestedSourceDir = join(attempt, 'batch-901');
    const unselectedSourceDir = join(attempt, 'batch-902');
    mkdirSync(nestedSourceDir, { recursive: true });
    mkdirSync(unselectedSourceDir, { recursive: true });

    const miniManifest: ManifestBatch[] = [
      {
        batch: 'batch-901',
        kind: 'universal',
        file: 'batch-901.png',
        cells: [
          {
            cell: 1,
            category: 'Овощи',
            name: 'Тест один',
            nameEn: 'Test one',
            hint: 'x',
            action: 'update-image',
          },
        ],
      },
      {
        batch: 'batch-902',
        kind: 'universal',
        file: 'batch-902.png',
        cells: [
          {
            cell: 1,
            category: 'Овощи',
            name: 'Тест два',
            nameEn: 'Test two',
            hint: 'x',
            action: 'update-image',
          },
        ],
      },
    ];

    const sourceBytes = await toWebp(await colouredObject());
    const nestedCell = join(nestedSourceDir, 'batch-901-1.webp');
    const unselectedCell = join(unselectedSourceDir, 'batch-902-1.webp');
    writeFileSync(nestedCell, sourceBytes);
    writeFileSync(unselectedCell, sourceBytes);

    // 1. Without --accept-dir: reviewDir === source batch dir (direct, parent symlink, and nested) must fail.
    const symlinkReview = join(root, 'review-symlink');
    symlinkSync(nestedSourceDir, symlinkReview);
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        reviewDir: symlinkReview,
        reportPath: join(root, 'report.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/ссылка/);
    for (const reviewDir of [
      nestedSourceDir,
      join(nestedSourceDir, 'sub'),
      join(symlinkReview, 'sub'),
    ]) {
      await expect(
        runAcceptance({
          dir: attempt,
          manifest: miniManifest,
          batchIds: ['batch-901'],
          attempt: 1,
          reviewDir,
          reportPath: join(root, 'report.json'),
          ocrName: 'fake',
          ocr: fakeOkOcr,
        })
      ).rejects.toThrow(/каталога пачки/);
    }

    // 2. Hard link in another reviewDir pointing to nested source (without and with --accept-dir) must fail by inode.
    const hardlinkReview = join(root, 'hardlink-review');
    mkdirSync(hardlinkReview, { recursive: true });
    linkSync(nestedCell, join(hardlinkReview, 'batch-901-1.webp'));
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        reviewDir: hardlinkReview,
        reportPath: join(root, 'report-hl.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/Конфликт файлов/);
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        acceptDir,
        reviewDir: hardlinkReview,
        reportPath: join(root, 'report-hl-accept.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/Конфликт файлов/);

    // 3. Report or review inside an unselected source batch dir or a reserved/ready accept batch dir must fail BEFORE creating anything.
    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        reviewDir: join(root, 'ok-review-1'),
        reportPath: join(unselectedSourceDir, 'report.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/каталога пачки/);

    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-901'],
        attempt: 1,
        acceptDir,
        reviewDir: join(acceptDir, 'batch-901', 'review'),
        reportPath: join(root, 'report-nested-accept.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/каталога пачки/);
    expect(existsSync(join(acceptDir, 'batch-901'))).toBe(false);

    // Retry with valid reviewDir & reportPath succeeds and keeps nested sources intact; subsequent review inside ready accept batch dir is also rejected.
    const okReport = await runAcceptance({
      dir: attempt,
      manifest: miniManifest,
      batchIds: ['batch-901'],
      attempt: 1,
      acceptDir,
      reviewDir: join(root, 'ok-review-2'),
      reportPath: join(root, 'report-ok.json'),
      ocrName: 'fake',
      ocr: fakeOkOcr,
    });
    expect(okReport.accepted).toEqual(['batch-901']);
    expect(readFileSync(nestedCell)).toEqual(sourceBytes);
    expect(readFileSync(unselectedCell)).toEqual(sourceBytes);

    await expect(
      runAcceptance({
        dir: attempt,
        manifest: miniManifest,
        batchIds: ['batch-902'],
        attempt: 1,
        acceptDir,
        reviewDir: join(acceptDir, 'batch-901'),
        reportPath: join(root, 'report-ready-collision.json'),
        ocrName: 'fake',
        ocr: fakeOkOcr,
      })
    ).rejects.toThrow(/каталога пачки/);
  }, 60_000);
});
