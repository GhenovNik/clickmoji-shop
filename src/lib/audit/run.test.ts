import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAuditCheck } from './run';
import {
  createNpmAuditRunner,
  NPM_MAX_STDERR_BYTES,
  NPM_REGISTRY,
  NPM_TIMEOUT_MS,
} from './npm-runner';
import {
  advisory,
  allowlistJson,
  EMPTY_PROD,
  entry,
  fakeRunner,
  fixturesRunner,
  forbiddenRunner,
  initialAllowlistJson,
  liveFull,
  liveProduction,
  node,
  reportJson,
  reportWithRawVulnerabilities,
  REPO_ROOT,
  text,
} from './test-helpers';
import type { ReportLabel } from './types';

const NOW = '2026-10-04T12:00:00.000Z';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'audit-check-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

// Process-lifecycle tests must not depend on the repository allowlist or its expiry dates.
function isolatedAuditScript(): string {
  const root = tempDir();
  mkdirSync(path.join(root, 'scripts'));
  const script = path.join(root, 'scripts', 'audit-check.ts');
  cpSync(path.join(REPO_ROOT, 'scripts', 'audit-check.ts'), script);
  cpSync(path.join(REPO_ROOT, 'src', 'lib', 'audit'), path.join(root, 'src', 'lib', 'audit'), {
    recursive: true,
    filter: (source) => !source.endsWith('.test.ts') && !source.endsWith('test-helpers.ts'),
  });
  writeFileSync(path.join(root, 'audit-allowlist.json'), allowlistJson([]));
  return script;
}

function fakeNpm(directory: string, body: string): string {
  const file = path.join(directory, 'npm');
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

async function waitFor(
  probe: () => boolean,
  timeoutMs: number,
  description?: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error(`${description ?? 'the condition'} was not met within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function isRunning(pid: number | undefined): boolean {
  if (pid === undefined) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fixture code that publishes its own pid: the file is written aside and renamed into place, so a
 * pid file that exists is always complete. `file` is a JavaScript expression in the fixture.
 */
function publishPid(file: string): string {
  return `require('node:fs').writeFileSync(${file} + '.part', String(process.pid)); require('node:fs').renameSync(${file} + '.part', ${file});`;
}

/**
 * The pid published by `publishPid`, or null before that. Never 0: signal 0 to pid 0 always succeeds
 * and SIGKILL to it hits the test's own process group.
 */
function readPid(file: string): number | null {
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8'));
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function settleDeadline(timeoutMs: number): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the npm runner did not settle within ${timeoutMs} ms`)),
      timeoutMs
    );
    timer.unref();
  });
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the check process did not exit within ${timeoutMs} ms`)),
      timeoutMs
    );
    if (child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(timer);
      resolve(child.signalCode);
      return;
    }
    child.once('exit', (_code, signal) => {
      clearTimeout(timer);
      resolve(signal);
    });
  });
}

function options(overrides: Partial<Parameters<typeof runAuditCheck>[0]> = {}) {
  return {
    runner: fixturesRunner(liveFull(), liveProduction()).runner,
    readAllowlistFile: () => initialAllowlistJson(),
    findProjectNpmrc: () => null,
    now: new Date(NOW),
    ...overrides,
  };
}

describe('AC-4 allowlist expiry in UTC', () => {
  it('AC-5 keeps the exception valid at 23:59:59.999Z of the expires day', async () => {
    const decision = await runAuditCheck(
      options({
        readAllowlistFile: () => initialAllowlistJson({ expires: '2026-10-04' }),
        now: new Date('2026-10-04T23:59:59.999Z'),
      })
    );

    expect(decision.exitCode).toBe(0);
    expect(text(decision)).toContain('2026-10-04');
  });

  it('AC-5 rejects the exception at 00:00:00.000Z of the next day', async () => {
    const decision = await runAuditCheck(
      options({
        readAllowlistFile: () => initialAllowlistJson({ expires: '2026-10-04' }),
        now: new Date('2026-10-05T00:00:00.000Z'),
      })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [schema]');
    expect(text(decision)).toContain('exceptions[0].expires 2026-10-04 is in the past');
  });

  it('AC-5 rejects an expired exception even when its advisory is absent from the report', async () => {
    const cleanReport = reportJson({
      'low-pkg': node({
        name: 'low-pkg',
        severity: 'low',
        via: [advisory({ name: 'low-pkg', severity: 'low' })],
      }),
    });

    const decision = await runAuditCheck(
      options({
        runner: fixturesRunner(cleanReport, EMPTY_PROD).runner,
        readAllowlistFile: () => initialAllowlistJson({ expires: '2026-10-01' }),
        now: new Date(NOW),
      })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('exceptions[0].expires 2026-10-01 is in the past');
  });

  it('AC-5 rejects an expired exception before npm is called at all', async () => {
    const decision = await runAuditCheck(
      options({
        runner: forbiddenRunner(),
        readAllowlistFile: () => initialAllowlistJson({ expires: '2026-10-01' }),
      })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [schema]');
    expect(text(decision)).toContain('exceptions[0].expires 2026-10-01 is in the past');
  });

  it.each([['2026-02-30'], ['2026-13-01']])(
    'AC-5 rejects the impossible expires date %s',
    async (expires) => {
      const decision = await runAuditCheck(
        options({ readAllowlistFile: () => initialAllowlistJson({ expires }) })
      );

      expect(decision.exitCode).toBe(1);
      expect(text(decision)).toContain('must be an existing calendar date (YYYY-MM-DD)');
    }
  );
});

const malformedReports: Array<[string, string, string]> = [
  ['stdout is not JSON', 'not json at all', 'stdout is not valid JSON'],
  [
    'a report that carries an npm error field',
    JSON.stringify({
      error: { code: 'ECONNREFUSED', summary: 'request to https://registry.npmjs.org failed' },
    }),
    'report carries an npm error field',
  ],
  [
    'a report with auditReportVersion 1',
    JSON.stringify({ auditReportVersion: 1, vulnerabilities: {} }),
    'auditReportVersion must be 2',
  ],
  [
    'a missing auditReportVersion',
    JSON.stringify({ vulnerabilities: {} }),
    'auditReportVersion must be 2',
  ],
  [
    'vulnerabilities as an array',
    JSON.stringify({ auditReportVersion: 2, vulnerabilities: [] }),
    'vulnerabilities must be a JSON object',
  ],
  [
    'vulnerabilities as null',
    JSON.stringify({ auditReportVersion: 2, vulnerabilities: null }),
    'vulnerabilities must be a JSON object',
  ],
  [
    'a node without a name',
    reportJson({ braces: { severity: 'high', via: [advisory()] } }),
    'vulnerabilities.braces.name must be a string',
  ],
  [
    'a node whose name is not a string',
    reportJson({ braces: { name: 7, severity: 'high', via: [advisory()] } }),
    'vulnerabilities.braces.name must be a string',
  ],
  [
    'an unknown node severity',
    reportJson({ braces: node({ severity: 'severe' }) }),
    'vulnerabilities.braces.severity must be one of info, low, moderate, high, critical',
  ],
  [
    'a node without a severity',
    reportJson({ braces: { name: 'braces', via: [advisory()] } }),
    'vulnerabilities.braces.severity must be one of info, low, moderate, high, critical',
  ],
  [
    'an empty via array',
    reportJson({ braces: node({ via: [] }) }),
    'vulnerabilities.braces.via must be a non-empty array',
  ],
  [
    'a missing via array',
    reportJson({ braces: { name: 'braces', severity: 'high' } }),
    'vulnerabilities.braces.via must be a non-empty array',
  ],
  [
    'a via element that is a number',
    reportJson({ braces: node({ via: [7] }) }),
    'vulnerabilities.braces.via[0] must be a string or an advisory object',
  ],
  [
    'a via element that is null',
    reportJson({ braces: node({ via: [null] }) }),
    'vulnerabilities.braces.via[0] must be a string or an advisory object',
  ],
  [
    'an advisory without a name',
    reportJson({ braces: node({ via: [{ url: advisory().url, severity: 'high' }] }) }),
    'vulnerabilities.braces.via[0].name must be a string',
  ],
  [
    'an advisory whose name is not a string',
    reportJson({ braces: node({ via: [{ name: 7, severity: 'high' }] }) }),
    'vulnerabilities.braces.via[0].name must be a string',
  ],
  [
    'an advisory without a severity',
    reportJson({
      braces: node({ via: [{ name: 'braces', url: advisory().url }] }),
    }),
    'vulnerabilities.braces.via[0].severity must be one of info, low, moderate, high, critical',
  ],
  [
    'an advisory with an unknown severity',
    reportJson({ braces: node({ via: [{ name: 'braces', severity: 'severe' }] }) }),
    'vulnerabilities.braces.via[0].severity must be one of info, low, moderate, high, critical',
  ],
];

describe('AC-8 report format errors fail closed', () => {
  it.each(malformedReports)('rejects %s', async (_title, badStdout, expected) => {
    for (const label of ['full', 'production'] as ReportLabel[]) {
      const reportName = label === 'full' ? 'full report' : 'production report';
      const { runner } = fixturesRunner(
        label === 'full' ? badStdout : liveFull(),
        label === 'production' ? badStdout : liveProduction()
      );

      const decision = await runAuditCheck(options({ runner }));

      expect(decision.exitCode).toBe(1);
      expect(text(decision)).toContain('error [format]');
      expect(text(decision)).toContain(reportName);
      expect(text(decision)).toContain(expected);
    }
  });
});

describe('Н-03 report values that reach the failure message', () => {
  it.each(['full', 'production'] as ReportLabel[])(
    'prints an injected %s report node key as one printable line',
    async (label) => {
      const badReport = reportWithRawVulnerabilities(
        `{"x\\n::error::injected": ${JSON.stringify({ severity: 'high', via: ['micromatch'] })}}`
      );
      const { runner } = fixturesRunner(
        label === 'full' ? badReport : liveFull(),
        label === 'production' ? badReport : liveProduction()
      );

      const decision = await runAuditCheck(options({ runner }));

      expect(decision.exitCode).toBe(1);
      expect(text(decision)).toContain('error [format]');
      expect(text(decision)).toContain('vulnerabilities.x ::error::injected.name must be a string');
      expect(text(decision)).not.toMatch(/^::error::/m);
    }
  );

  it('prints an injected allowlist field name as one printable line', async () => {
    const raw = `{\n  "version": 1,\n  "exceptions": [],\n  "x\\n::error::injected": 1\n}\n`;

    const decision = await runAuditCheck(options({ readAllowlistFile: () => raw }));

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [schema]');
    expect(text(decision)).toContain('unknown field "x ::error::injected"');
    expect(text(decision)).not.toMatch(/^::error::/m);
  });
});

describe('AC-9 npm process failures', () => {
  it('fails closed when npm cannot be started at all', async () => {
    const runner = createNpmAuditRunner({ command: path.join(tempDir(), 'missing-npm') });

    const decision = await runAuditCheck(options({ runner }));

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('full report');
    expect(text(decision)).toContain('ENOENT');
  });

  it('fails closed when npm is terminated by a signal even with a valid report on stdout', async () => {
    const command = fakeNpm(
      tempDir(),
      "process.stdout.write('{}'); process.kill(process.pid, 'SIGTERM');"
    );

    const decision = await runAuditCheck(
      options({ runner: createNpmAuditRunner({ command }), timeoutMs: 10_000 })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('terminated by signal SIGTERM');
  });

  it('fails closed when npm exits with status 2 and a valid report on stdout', async () => {
    const command = fakeNpm(
      tempDir(),
      `process.stdout.write(${JSON.stringify(liveFull())}); process.exit(2);`
    );

    const decision = await runAuditCheck(
      options({ runner: createNpmAuditRunner({ command }), timeoutMs: 10_000 })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('exited with status 2');
    expect(text(decision)).toContain('full report');
  });

  it('fails closed when only the second npm call breaks', async () => {
    const { runner } = fakeRunner((_call, index) => ({
      stdout: index === 0 ? liveFull() : liveProduction(),
      status: index === 0 ? 1 : 2,
    }));

    const decision = await runAuditCheck(options({ runner }));

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('production report');
    expect(text(decision)).toContain('exited with status 2');
  });

  it('treats exit status 1 with the same valid report as the normal path', async () => {
    const { runner } = fakeRunner((_call, index) => ({
      stdout: index === 0 ? liveFull() : liveProduction(),
      status: 1,
    }));

    const decision = await runAuditCheck(options({ runner }));

    expect(decision.exitCode).toBe(0);
    expect(text(decision)).toContain('allowed advisory GHSA-vfj7-8cjw-p6xm');
  });

  it('terminates a real npm child that overruns the timeout', async () => {
    const directory = tempDir();
    const marker = path.join(directory, 'late-marker.txt');
    const command = fakeNpm(
      directory,
      `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 3000); setTimeout(() => {}, 30000);`
    );

    const started = Date.now();
    const decision = await runAuditCheck(
      options({ runner: createNpmAuditRunner({ command }), timeoutMs: 1_000 })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('timed out after 1000 ms');
    expect(Date.now() - started).toBeLessThan(2_500);

    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  it('bounds the wall time when a grandchild of npm keeps the stdout pipe open', async () => {
    const directory = tempDir();
    const marker = path.join(directory, 'grandchild-marker.txt');
    const wrapper = path.join(directory, 'npm');
    writeFileSync(
      wrapper,
      ['#!/bin/sh', `( sleep 6; touch '${marker}' ) &`, 'wait', ''].join('\n')
    );
    chmodSync(wrapper, 0o755);

    const started = Date.now();
    const decision = await runAuditCheck(
      options({ runner: createNpmAuditRunner({ command: wrapper }), timeoutMs: 1_000 })
    );
    const elapsed = Date.now() - started;

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('timed out after 1000 ms');
    expect(elapsed).toBeLessThan(2_500);

    await new Promise((resolve) => setTimeout(resolve, 6_500));
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it('bounds the wall time when a detached grandchild keeps the pipe open after the kill', async () => {
    const directory = tempDir();
    const startedMarker = path.join(directory, 'detached-grandchild-started.txt');
    const releaseMarker = path.join(directory, 'detached-grandchild-release.txt');
    const lateMarker = path.join(directory, 'detached-grandchild-late.txt');
    const eventWaitMs = 30_000;
    // the grandchild can only hold the pipe while the runner waits for it if the fake npm reaches
    // its spawn before the timeout fires, and a node start-up under load costs hundreds of
    // milliseconds, so the timeout carries a reserve instead of racing that start-up: 15 s against a
    // start-up measured at 281 ms while the full suite saturated ten cores
    const spawnReserveMs = 15_000;
    const settleMarginMs = 2_500;
    const settleDeadlineMs = spawnReserveMs + settleMarginMs + 3_000;
    // the grandchild reports the wall clock of its own start, then keeps the pipe open until the test
    // releases it and writes the late marker, so the survival is observed as events and no wait rides
    // on a fixed delay
    const grandchild = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(startedMarker)}, String(Date.now()));`,
      'const idle = new Int32Array(new SharedArrayBuffer(4));',
      'const giveUpAt = Date.now() + 60_000;',
      `while (!fs.existsSync(${JSON.stringify(releaseMarker)}) && Date.now() < giveUpAt) {`,
      '  Atomics.wait(idle, 0, 0, 25);',
      '}',
      `fs.writeFileSync(${JSON.stringify(lateMarker)}, 'late');`,
    ].join('\n');
    const command = fakeNpm(
      directory,
      [
        "const { spawn } = require('node:child_process');",
        `spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();`,
        'setTimeout(() => {}, 25_000);',
      ].join('\n')
    );

    const started = Date.now();
    const result = await Promise.race([
      createNpmAuditRunner({ command })([], { ...process.env }, spawnReserveMs),
      settleDeadline(settleDeadlineMs),
    ]);
    const elapsed = Date.now() - started;

    expect(result.timedOut).toBe(true);
    // the runner settles on its timeout plus the 250 ms grace, not on the pipe the grandchild holds:
    // the deadline of the race stays above that bound so this assertion is the one that fires
    expect(elapsed).toBeLessThan(spawnReserveMs + settleMarginMs);
    // the grandchild left the process group, so only the grace timer could end the wait: it has to
    // still be alive after the kill, which the marker it writes after the release proves, and its own
    // start has to fall before the timeout, or it never held the pipe the runner was waiting for
    await waitFor(
      () => existsSync(startedMarker),
      eventWaitMs,
      'the fake npm spawning the detached grandchild'
    );
    const grandchildStartedAt = Number(readFileSync(startedMarker, 'utf8'));

    if (grandchildStartedAt > started + spawnReserveMs) {
      throw new Error(
        `the detached grandchild started ${grandchildStartedAt - started} ms into the run, at or after the ${spawnReserveMs} ms timeout, so it never held the pipe while the runner waited`
      );
    }

    writeFileSync(releaseMarker, 'release');
    await waitFor(
      () => existsSync(lateMarker),
      eventWaitMs,
      'the detached grandchild writing the late marker'
    );
  }, 90_000);

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'leaves no npm process or config behind when interrupted by %s',
    async (interruption) => {
      const directory = tempDir();
      const pidFile = path.join(directory, 'npm.pid');
      const grandchildPidFile = path.join(directory, 'grandchild.pid');
      const configFile = path.join(directory, 'config-directory.txt');
      const logFile = path.join(directory, 'npm-calls.log');
      const isolatedTmp = path.join(directory, 'tmp');
      mkdirSync(isolatedTmp);
      const sentinel = path.join(isolatedTmp, 'audit-check-unrelated');
      mkdirSync(sentinel);
      writeFileSync(path.join(sentinel, 'keep.txt'), 'unrelated');
      const grandchild = [publishPid('process.argv[1]'), 'setTimeout(() => {}, 25_000);'].join(
        '\n'
      );
      fakeNpm(
        directory,
        [
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          `fs.appendFileSync(${JSON.stringify(logFile)}, 'audit\\n');`,
          "const config = process.argv.find(arg => arg.startsWith('--userconfig='));",
          `fs.writeFileSync(${JSON.stringify(configFile)}, path.dirname(config.slice('--userconfig='.length)));`,
          `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}, ${JSON.stringify(grandchildPidFile)}], { stdio: 'inherit' });`,
          // The pid file is the final startup marker; the grandchild has its own marker.
          publishPid(JSON.stringify(pidFile)),
          'setTimeout(() => {}, 25_000);',
        ].join('\n')
      );
      const check = spawn(process.execPath, ['--import', 'tsx', isolatedAuditScript()], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: `${directory}${path.delimiter}${process.env.PATH ?? ''}`,
          TMPDIR: isolatedTmp,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      try {
        await waitFor(
          () => readPid(pidFile) !== null && readPid(grandchildPidFile) !== null,
          20_000,
          'the fake npm and its grandchild reporting their pids'
        );
        const npmPid = readPid(pidFile)!;
        const grandchildPid = readPid(grandchildPidFile)!;
        const configDirectory = readFileSync(configFile, 'utf8');
        expect(existsSync(path.join(configDirectory, 'user.npmrc'))).toBe(true);
        expect(existsSync(path.join(configDirectory, 'global.npmrc'))).toBe(true);
        const exited = waitForExit(check, 20_000);
        check.kill(interruption);
        expect(await exited).toBe(interruption);
        expect(check.exitCode).toBeNull();
        await waitFor(() => !isRunning(npmPid) && !isRunning(grandchildPid), 10_000);
        expect(isRunning(npmPid)).toBe(false);
        expect(isRunning(grandchildPid)).toBe(false);
        expect(readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(1);
        expect(existsSync(configDirectory)).toBe(false);
        expect(readdirSync(isolatedTmp).filter((name) => name.startsWith('audit-check-'))).toEqual([
          'audit-check-unrelated',
        ]);
        expect(readFileSync(path.join(sentinel, 'keep.txt'), 'utf8')).toBe('unrelated');
      } finally {
        // Also bounded when a mutation breaks forwarding or startup assertions fail.
        for (const file of [pidFile, grandchildPidFile]) {
          const pid = readPid(file);
          if (pid !== null) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              // A grandchild shares npm's group, or the group is already gone.
            }
            if (isRunning(pid)) process.kill(pid, 'SIGKILL');
          }
        }
        if (check.exitCode === null && check.signalCode === null) {
          const exited = waitForExit(check, 5_000);
          check.kill('SIGKILL');
          await exited;
        }
      }
    },
    60_000
  );

  it.each([0, 2])(
    'removes only its config directory after npm exits with status %s',
    async (status) => {
      const directory = tempDir();
      const isolatedTmp = path.join(directory, 'tmp');
      mkdirSync(isolatedTmp);
      const sentinel = path.join(isolatedTmp, 'audit-check-unrelated');
      mkdirSync(sentinel);
      writeFileSync(path.join(sentinel, 'keep.txt'), 'unrelated');
      const configFile = path.join(directory, 'config-directory.txt');
      fakeNpm(
        directory,
        [
          "const fs = require('node:fs');",
          "const config = process.argv.find(arg => arg.startsWith('--userconfig='));",
          `fs.writeFileSync(${JSON.stringify(configFile)}, require('node:path').dirname(config.slice('--userconfig='.length)));`,
          `process.stdout.write(${JSON.stringify(EMPTY_PROD)});`,
          `process.exitCode = ${status};`,
        ].join('\n')
      );
      const check = spawn(process.execPath, ['--import', 'tsx', isolatedAuditScript()], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: `${directory}${path.delimiter}${process.env.PATH ?? ''}`,
          TMPDIR: isolatedTmp,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        expect(await waitForExit(check, 20_000)).toBeNull();
        expect(check.exitCode).toBe(status === 0 ? 0 : 1);
        const configDirectory = readFileSync(configFile, 'utf8');
        expect(path.dirname(configDirectory)).toBe(isolatedTmp);
        expect(path.basename(configDirectory)).toMatch(/^audit-check-/);
        expect(existsSync(configDirectory)).toBe(false);
        expect(readdirSync(isolatedTmp).filter((name) => name.startsWith('audit-check-'))).toEqual([
          'audit-check-unrelated',
        ]);
        expect(readFileSync(path.join(sentinel, 'keep.txt'), 'utf8')).toBe('unrelated');
      } finally {
        if (check.exitCode === null && check.signalCode === null) {
          const exited = waitForExit(check, 5_000);
          check.kill('SIGKILL');
          await exited;
        }
      }
    },
    30_000
  );

  it.each(['success', 'error', 'timeout', 'overflow'] as const)(
    'restores the exact signal listener baseline after repeated %s calls',
    async (mode) => {
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
      const sentinel = (): void => {};
      for (const signal of signals) process.on(signal, sentinel);
      const baseline = signals.map((signal) => process.rawListeners(signal));
      const directory = tempDir();
      const command =
        mode === 'error'
          ? path.join(directory, 'missing-npm')
          : fakeNpm(
              directory,
              mode === 'timeout'
                ? 'setTimeout(() => {}, 25_000);'
                : "process.stdout.write('x'.repeat(4096));"
            );
      try {
        for (let call = 0; call < 3; call++) {
          const result = await createNpmAuditRunner({
            command,
            maxOutputBytes: mode === 'overflow' ? 1024 : undefined,
          })([], { ...process.env }, mode === 'timeout' ? 50 : 10_000);
          expect(result.error !== null).toBe(mode === 'error');
          expect(result.timedOut).toBe(mode === 'timeout');
          expect(result.overflow).toBe(mode === 'overflow');
          if (mode === 'success') expect(result.status).toBe(0);
          for (const [index, signal] of signals.entries()) {
            const listeners = process.rawListeners(signal);
            expect(listeners).toHaveLength(baseline[index].length);
            listeners.forEach((listener, position) =>
              expect(listener).toBe(baseline[index][position])
            );
          }
        }
        await runAuditCheck(options());
        await expect(
          runAuditCheck(
            options({
              runner: async () => {
                throw new Error('runner failed');
              },
            })
          )
        ).rejects.toThrow('runner failed');
        for (const [index, signal] of signals.entries()) {
          const listeners = process.rawListeners(signal);
          expect(listeners).toHaveLength(baseline[index].length);
          listeners.forEach((listener, position) =>
            expect(listener).toBe(baseline[index][position])
          );
        }
      } finally {
        for (const [index, signal] of signals.entries()) {
          for (const listener of process.rawListeners(signal)) {
            if (!baseline[index].includes(listener)) {
              process.removeListener(signal, listener as () => void);
            }
          }
          process.removeListener(signal, sentinel);
        }
      }
    },
    30_000
  );

  it('keeps a well-formed prefix when a four-byte symbol crosses the stderr cap', async () => {
    const command = fakeNpm(
      tempDir(),
      `process.stderr.write('a'.repeat(4093) + '😀😀'); process.exitCode = 2;`
    );
    const result = await createNpmAuditRunner({ command })([], { ...process.env }, 10_000);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe('a'.repeat(4093));
    expect(Buffer.byteLength(result.stderr, 'utf8')).toBeLessThanOrEqual(NPM_MAX_STDERR_BYTES);
    expect(result.stderr.isWellFormed()).toBe(true);
  }, 20_000);

  it('keeps the first bytes of npm stderr for a status outside {0, 1}', async () => {
    const command = fakeNpm(
      tempDir(),
      "process.stderr.write('npm ERR! code ENOTFOUND\\nnpm ERR! network ENOTFOUND registry.npmjs.org'); process.exit(2);"
    );

    const decision = await runAuditCheck(
      options({ runner: createNpmAuditRunner({ command }), timeoutMs: 10_000 })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('exited with status 2');
    expect(text(decision)).toContain('npm ERR! code ENOTFOUND npm ERR! network ENOTFOUND');
  }, 20_000);

  it('caps the kept npm stderr and keeps it out of stdout', async () => {
    const noise = `npm ERR! start${'y'.repeat(NPM_MAX_STDERR_BYTES)}`;
    const command = fakeNpm(
      tempDir(),
      `process.stderr.write(${JSON.stringify(noise)}); process.exit(2);`
    );

    const result = await createNpmAuditRunner({ command })([], { ...process.env }, 10_000);

    expect(result.stderr).toHaveLength(NPM_MAX_STDERR_BYTES);
    expect(result.stderr.startsWith('npm ERR! start')).toBe(true);
    expect(result.stdout).toBe('');
  }, 20_000);

  it('caps the kept npm stderr by bytes and not by UTF-16 units', async () => {
    const snowman = String.fromCharCode(0x2603);
    const chunk = `const snowman = String.fromCharCode(0x2603).repeat(700);
const write = () => require('node:fs').writeSync(2, snowman);
write();
setTimeout(() => { write(); setTimeout(() => { write(); process.exit(2); }, 30); }, 30);`;
    const command = fakeNpm(tempDir(), chunk);

    const result = await createNpmAuditRunner({ command })([], { ...process.env }, 10_000);

    expect(Buffer.byteLength(result.stderr, 'utf8')).toBeLessThanOrEqual(NPM_MAX_STDERR_BYTES);
    expect(result.stderr.startsWith(snowman)).toBe(true);
    expect(result.stderr).not.toContain('\ufffd');
    // the cap cuts on a character boundary: 4096 bytes hold 1365 whole three-byte characters
    expect(result.stderr).toBe(snowman.repeat(1365));
  }, 20_000);

  it('keeps one terminate implementation in the runner module', () => {
    const source = readFileSync(
      path.join(REPO_ROOT, 'src', 'lib', 'audit', 'npm-runner.ts'),
      'utf8'
    );

    expect(source).not.toMatch(/^function terminate\b/m);
    expect(source.match(/const terminate = \(\): void =>/g)).toHaveLength(1);
  });

  it('spawns npm in the requested working directory', async () => {
    const directory = tempDir();
    const command = fakeNpm(directory, 'process.stdout.write(process.cwd());');

    const result = await createNpmAuditRunner({ command, cwd: directory })(
      [],
      { ...process.env },
      10_000
    );

    expect(result.status).toBe(0);
    expect(realpathSync(result.stdout)).toBe(realpathSync(directory));
  }, 20_000);

  it('fails closed when npm output exceeds the stdout buffer', async () => {
    const command = fakeNpm(tempDir(), "process.stdout.write('x'.repeat(4096)); process.exit(0);");

    const decision = await runAuditCheck(
      options({
        runner: createNpmAuditRunner({ command, maxOutputBytes: 1024 }),
        timeoutMs: 10_000,
      })
    );

    expect(decision.exitCode).toBe(1);
    expect(text(decision)).toContain('error [process]');
    expect(text(decision)).toContain('more than 1024 bytes of output');
  }, 20_000);
});

describe('AC-10 npm invocation isolation', () => {
  it('calls npm exactly twice with the pinned arguments and empty config files', async () => {
    const { runner, calls } = fixturesRunner(liveFull(), liveProduction());

    const decision = await runAuditCheck(options({ runner }));

    expect(decision.exitCode).toBe(0);
    expect(calls).toHaveLength(2);

    const userConfig = calls[0].args
      .find((arg) => arg.startsWith('--userconfig='))
      ?.slice('--userconfig='.length);
    const globalConfig = calls[0].args
      .find((arg) => arg.startsWith('--globalconfig='))
      ?.slice('--globalconfig='.length);

    expect(userConfig).toBeDefined();
    expect(globalConfig).toBeDefined();
    expect(userConfig).not.toBe(globalConfig);
    expect(calls[0].args).toEqual([
      'audit',
      '--json',
      '--include=dev',
      '--include=optional',
      '--include=peer',
      '--offline=false',
      `--registry=${NPM_REGISTRY}`,
      `--userconfig=${userConfig}`,
      `--globalconfig=${globalConfig}`,
    ]);
    const secondUserConfig = calls[1].args
      .find((arg) => arg.startsWith('--userconfig='))
      ?.slice('--userconfig='.length);
    const secondGlobalConfig = calls[1].args
      .find((arg) => arg.startsWith('--globalconfig='))
      ?.slice('--globalconfig='.length);

    expect(calls[1].args).toEqual([
      'audit',
      '--json',
      '--omit=dev',
      '--include=optional',
      '--include=peer',
      '--offline=false',
      `--registry=${NPM_REGISTRY}`,
      `--userconfig=${secondUserConfig}`,
      `--globalconfig=${secondGlobalConfig}`,
    ]);
    expect(calls[0].configFiles).toEqual({ userconfig: '', globalconfig: '' });
    expect(calls[0].timeoutMs).toBe(NPM_TIMEOUT_MS);
    expect(NPM_TIMEOUT_MS).toBe(120_000);
  });

  it('strips NODE_ENV and every npm_config variable from the child environment', async () => {
    const env = process.env as Record<string, string | undefined>;
    const previous = {
      NODE_ENV: env.NODE_ENV,
      offline: env.npm_config_offline,
      registry: env.NPM_CONFIG_REGISTRY,
    };
    env.NODE_ENV = 'production';
    env.npm_config_offline = 'true';
    env.NPM_CONFIG_REGISTRY = 'http://127.0.0.1:9/';

    try {
      const { runner, calls } = fixturesRunner(liveFull(), liveProduction());

      const decision = await runAuditCheck(options({ runner }));

      expect(decision.exitCode).toBe(0);
      for (const call of calls) {
        expect(Object.keys(call.env).filter((key) => /^npm_config_/i.test(key))).toEqual([]);
        expect(call.env).not.toHaveProperty('NODE_ENV');
      }
      expect(env.NODE_ENV).toBe('production');
    } finally {
      if (previous.NODE_ENV === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = previous.NODE_ENV;
      if (previous.offline === undefined) delete env.npm_config_offline;
      else env.npm_config_offline = previous.offline;
      if (previous.registry === undefined) delete env.NPM_CONFIG_REGISTRY;
      else env.NPM_CONFIG_REGISTRY = previous.registry;
    }
  });

  it.each([['registry=http://127.0.0.1:9/'], ['offline=true'], ['dev=true'], ['# a comment only']])(
    'refuses to run npm when a project .npmrc exists (%s)',
    async (content) => {
      const directory = tempDir();
      const npmrc = path.join(directory, '.npmrc');
      writeFileSync(npmrc, content);

      const decision = await runAuditCheck(options({ findProjectNpmrc: () => npmrc }));

      expect(decision.exitCode).toBe(1);
      expect(text(decision)).toContain('error [config]');
      expect(text(decision)).toContain('.npmrc');
      expect(text(decision)).toContain(npmrc);
    }
  );

  it('never calls npm when the project .npmrc check fails', async () => {
    const npmrc = path.join(tempDir(), '.npmrc');
    writeFileSync(npmrc, 'offline=true');
    const { runner, calls } = fixturesRunner(liveFull(), liveProduction());

    const decision = await runAuditCheck(options({ runner, findProjectNpmrc: () => npmrc }));

    expect(decision.exitCode).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it('keeps audit scope out of the environment: production entries are not inherited', async () => {
    const { runner, calls } = fixturesRunner(liveFull(), liveProduction());

    await runAuditCheck(options({ runner, readAllowlistFile: () => allowlistJson([entry()]) }));

    expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain('--include=dev');
    expect(calls[1].args).toContain('--omit=dev');
  });
});
