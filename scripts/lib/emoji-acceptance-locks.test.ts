// @vitest-environment node
import {
  ACCEPTANCE_CLI,
  makeDir,
  runAcceptanceCli,
  runImportCli,
  sheet3x3,
  visibleEntries,
  writeTextBatch,
} from './emoji-acceptance-helpers';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_REPO_ROOT } from '../../src/lib/services/safe-paths';

describe('атомарная публикация пачек, откат при сбое, гонки и совместимость flat-dir', () => {
  it('B2: конкурентный запуск с общими report/HTML и EIO rollback не затирает чужие отчёты и отпускает блокировку', async () => {
    const root = makeDir('emoji-b2-concurrent-eio-cli-');
    const attempt = join(root, 'attempt');
    const acceptDir = join(root, 'accept');
    const reviewDir = join(root, 'review');
    const reportPath = join(root, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    mkdirSync(attempt, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });

    writeFileSync(reportPath, '{"generation":"before"}\n');
    writeFileSync(htmlPath, '<!doctype html><html><body>before</body></html>\n');
    await writeTextBatch(attempt, 'text-010', [180, 110, 30]);
    await writeTextBatch(attempt, 'text-011', [30, 90, 200]);

    // 1. Real CLI A pauses right before commit marker, while real CLI B attempts to share report/reviewDir,
    // then A receives EIO and rolls back.
    const readyFile = join(root, 'a-ready');
    const goFile = join(root, 'a-go');
    const faultPreload = join(root, 'pause-and-eio.cjs');
    writeFileSync(
      faultPreload,
      `const fs = require('node:fs');
const { basename } = require('node:path');
const origRename = fs.renameSync;
const sab = new SharedArrayBuffer(4);
const view = new Int32Array(sab);
fs.renameSync = function(from, to) {
  if (basename(to).startsWith('.accept-commit-')) {
    fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
    const deadline = Date.now() + 45000;
    while (!fs.existsSync(${JSON.stringify(goFile)}) && Date.now() < deadline) {
      Atomics.wait(view, 0, 0, 25);
    }
    if (!fs.existsSync(${JSON.stringify(goFile)})) throw Error('test gate timed out');
    throw Object.assign(new Error('EIO: synthetic commit marker error'), { code: 'EIO' });
  }
  return origRename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const procA = spawn(
      process.execPath,
      [
        '--require',
        faultPreload,
        '--import',
        'tsx',
        ACCEPTANCE_CLI,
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
      ],
      { cwd: TOOL_REPO_ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stderrA = '';
    procA.stderr.on('data', (chunk) => {
      stderrA += String(chunk);
    });
    const exitA = new Promise<number | null>((resolveExit) => {
      procA.once('close', (code) => resolveExit(code));
    });

    const argsB = [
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
    try {
      // Run B only once A is paused with the shared output locks held.
      const waitDeadline = Date.now() + 60_000;
      while (
        !existsSync(readyFile) &&
        procA.exitCode === null &&
        procA.signalCode === null &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(readyFile), stderrA || 'CLI A did not reach the marker rename').toBe(true);

      const concurrentB = runAcceptanceCli(argsB);
      expect(concurrentB.status, concurrentB.stderr).toBe(1);
      expect(concurrentB.stderr).toContain('уже используется другим запуском приёмки');
    } finally {
      if (existsSync(readyFile)) writeFileSync(goFile, 'go');
      else procA.kill('SIGKILL');
      await exitA;
    }

    expect(await exitA).toBe(1);
    expect(stderrA).toContain('EIO: synthetic commit marker error');
    expect(readFileSync(reportPath, 'utf8')).toBe('{"generation":"before"}\n');
    expect(readFileSync(htmlPath, 'utf8')).toBe(
      '<!doctype html><html><body>before</body></html>\n'
    );
    expect(visibleEntries(acceptDir)).toEqual([]);

    // After A rolls back, B can acquire the same locks and publish its own batch and reports.
    const retryB = runAcceptanceCli(argsB);
    expect(retryB.status, retryB.stderr).toBe(0);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-011']);
    expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
    expect(visibleEntries(acceptDir)).toEqual(['text-011']);

    const importB = runImportCli([
      '--dir',
      acceptDir,
      '--batch',
      'text-010,text-011',
      '--out',
      join(root, 'import-b2'),
    ]);
    expect(importB.status, importB.stderr).toBe(0);
    expect(importB.stdout).toContain('Missing: text-010');
    expect(importB.stdout).not.toContain('text-011');
    expect(readFileSync(join(root, 'import-b2', 'preview.html'), 'utf8')).toContain(
      '<td>text-011#1</td>'
    );
  }, 180_000);

  it('после SIGKILL только один из двух процессов получает общий каталог вывода', async () => {
    const root = makeDir('emoji-atomic-directory-lock-');
    const attempt = join(root, 'input');
    const output = join(root, 'new-output');
    const reviewDir = join(output, 'review');
    const reportPath = join(output, 'report.json');
    const htmlPath = join(reviewDir, 'index.html');
    const preload = join(root, 'pause-before-html.cjs');
    const release = join(root, 'release');
    mkdirSync(attempt);
    const sheet = await sheet3x3([30, 90, 200]);
    writeFileSync(join(attempt, 'text-011.png'), sheet);
    writeFileSync(join(attempt, 'text-011-en.png'), sheet);
    writeFileSync(
      preload,
      `const fs = require('node:fs');
const original = fs.renameSync;
fs.renameSync = function(from, to) {
  if (to === ${JSON.stringify(htmlPath)}) {
    fs.writeFileSync(process.env.ACCEPTANCE_TEST_READY, '');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 45000;
    while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
      Atomics.wait(wait, 0, 0, 25);
    }
    if (!fs.existsSync(${JSON.stringify(release)})) throw Error('test gate timed out');
  }
  return original.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`
    );

    const baseArgs = ['--dir', attempt, '--batch', 'text-011'];
    const outputArgs = ['--review-dir', reviewDir, '--report', reportPath];
    const children: ReturnType<typeof spawn>[] = [];
    const start = (id: string) => {
      const ready = join(root, `ready-${id}`);
      const child = spawn(
        process.execPath,
        ['--require', preload, '--import', 'tsx', ACCEPTANCE_CLI, ...baseArgs, ...outputArgs],
        {
          cwd: TOOL_REPO_ROOT,
          env: { ...process.env, ACCEPTANCE_TEST_READY: ready },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );
      children.push(child);
      let stderr = '';
      child.stderr!.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const exited = new Promise<{
        id: string;
        code: number | null;
        signal: string | null;
        stderr: string;
      }>((resolveExit, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolveExit({ id, code, signal, stderr }));
      });
      return { ready, child, exited };
    };
    const waitUntilReady = async (path: string) => {
      const deadline = Date.now() + 60_000;
      while (!existsSync(path) && Date.now() < deadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      expect(existsSync(path)).toBe(true);
    };

    try {
      const original = start('original');
      await waitUntilReady(original.ready);
      original.child.kill('SIGKILL');
      expect((await original.exited).signal).toBe('SIGKILL');

      const first = start('first');
      const second = start('second');
      const loser = await Promise.race([first.exited, second.exited]);
      expect(loser.code, loser.stderr).toBe(1);
      expect(loser.stderr).toContain('уже используется другим запуском приёмки');
      const winner = loser.id === 'first' ? second : first;
      await waitUntilReady(winner.ready);
      expect(existsSync(loser.id === 'first' ? first.ready : second.ready)).toBe(false);

      // The other invocation uses the live HTML target as its JSON report.
      const crossRole = runAcceptanceCli([
        ...baseArgs,
        '--review-dir',
        join(root, 'other-review'),
        '--report',
        htmlPath,
      ]);
      expect(crossRole.status).toBe(1);
      expect(crossRole.stderr).toContain('уже используется другим запуском приёмки');

      writeFileSync(release, '');
      const completed = await winner.exited;
      expect(completed.code, completed.stderr).toBe(0);
      expect(readFileSync(htmlPath, 'utf8')).toContain('text-011 — принято');
      expect(JSON.parse(readFileSync(reportPath, 'utf8')).accepted).toEqual(['text-011']);
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  }, 180_000);
});
