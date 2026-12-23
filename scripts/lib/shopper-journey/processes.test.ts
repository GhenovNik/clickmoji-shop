// @vitest-environment node
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpuSeconds, ownRows, parseProcessList, readProcesses } from './processes.mjs';

const ledgerFile = join(process.cwd(), 'scripts/lib/shopper-journey/processes.mjs');
const sample = readFileSync(
  join(process.cwd(), 'scripts/lib/shopper-journey/testdata/ps-macos.txt'),
  'utf8'
).replace(/^#.*\n/, '');

describe('process list', () => {
  it('reads the real output, and refuses what it cannot read', () => {
    const rows = parseProcessList(sample);
    expect(rows).toHaveLength(4);
    expect(rows[2]).toEqual({
      pid: 58364,
      ppid: 58336,
      pgid: 58263,
      rssKb: 8352,
      cpu: 0.03,
      started: 'Tue Dec 22 15:15:25 2026',
      command: '/opt/tool/bin/python',
    });
    expect(() => parseProcessList('')).toThrow(/empty/);
    expect(() => parseProcessList(`${sample}\nps: something else`)).toThrow(/Unreadable/);
  });

  it('understands the CPU times of macOS and Linux', () => {
    expect(['0:00.05', '32:07.76', '01:02:03', '2-01:00:00'].map(cpuSeconds)).toEqual([
      0.05, 1927.76, 3723, 176400,
    ]);
    expect(() => cpuSeconds('-')).toThrow(/Unreadable/);
  });

  it('owns descendants and their groups, but not a stranger with a reused number', () => {
    const row = (pid: number, ppid: number, pgid: number, started = 'S') => ({
      pid,
      ppid,
      pgid,
      started,
      rssKb: 1,
      cpu: 0,
      command: 'x',
    });
    const state = { runner: 10, children: new Set([20]), known: new Set(['30@S', '40@S']) };
    const own = ownRows(
      [
        row(10, 9, 10),
        row(20, 10, 20),
        row(21, 20, 21),
        row(22, 1, 21), // orphan in the group of a descendant
        row(30, 1, 30, 'LATER'), // the number of an ended process of ours, used again
        row(31, 30, 30, 'LATER'),
        row(41, 1, 40), // orphan in the group of an ended leader of ours
        row(50, 9, 10), // the next command in the pipeline of the caller
        row(60, 1, 60),
      ],
      state
    );
    expect(own.map(({ pid }) => pid).sort()).toEqual([10, 20, 21, 22, 41]);
  });
});

describe('ledger', () => {
  let directory: string;
  let neighbour: ReturnType<typeof spawn>;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'journey-ledger-'));
    neighbour = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      detached: true,
    });
  });
  afterEach(() => {
    neighbour.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  });

  it('ends a stubborn tree with a detached grandchild and leaves the neighbour alone', async () => {
    // The ledger runs in a process of its own, as in the command: everything below it is the run.
    const idle = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
    const child = `require('child_process').spawn(process.execPath,
      ['-e', ${JSON.stringify(`${idle} console.log('G' + process.pid + '.')`)}],
      { detached: true, stdio: 'inherit' }); ${idle}`;
    const runner = `
      import { readFileSync } from 'node:fs';
      import { delay, ProcessLedger } from ${JSON.stringify(pathToFileURL(ledgerFile).href)};
      const ledger = new ProcessLedger({ recordPath: 'run.json' });
      const entry = ledger.start('tree', process.execPath, ['-e', ${JSON.stringify(child)}],
        { cwd: '.', env: {}, log: 'tree.log' });
      let deep;
      while (!(deep = /G(\\d+)\\./.exec(readFileSync('tree.log', 'utf8')))) await delay(50);
      await ledger.sample();
      const recorded = readFileSync('run.json', 'utf8');
      const left = await ledger.stopAll({ graceMs: 500 });
      console.log(JSON.stringify({ pids: [entry.pid, Number(deep[1])], recorded, left }));`;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', runner],
      { cwd: directory, timeout: 25_000 }
    );
    const { pids, recorded, left } = JSON.parse(stdout);
    expect(left).toEqual([]);
    for (const pid of pids) expect(recorded).toContain(`"pid": ${pid},`);
    const alive = (await readProcesses()).map((row: { pid: number }) => row.pid);
    for (const pid of pids) expect(alive).not.toContain(pid);
    expect(alive).toContain(neighbour.pid);
  }, 30_000);
});
