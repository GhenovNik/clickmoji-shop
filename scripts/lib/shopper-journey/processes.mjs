import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';

/**
 * The processes of one run. A process belongs to the run only because the run started it or saw it
 * as a descendant of one it started; it is remembered as pid plus start time, so a reused pid is
 * never taken for ours. Nothing is found by name, pattern or port.
 */

const PS_ARGUMENTS = ['-axo', 'pid=,ppid=,pgid=,rss=,time=,lstart=,comm='];

/** `[[days-]hours:]minutes:seconds[.hundredths]` of macOS and Linux, in seconds. */
export function cpuSeconds(text) {
  const match = /^(?:(\d+)-)?((?:\d+:){1,2})(\d+(?:\.\d+)?)$/.exec(text);
  if (!match) throw new Error(`Unreadable CPU time in the process list: ${text}`);
  const units = match[2].split(':').slice(0, -1).map(Number);
  const minutes = units.reduce((sum, unit) => sum * 60 + unit, 0);
  return Number(match[1] ?? 0) * 86400 + minutes * 60 + Number(match[3]);
}

export function parseProcessList(text) {
  const rows = text.split('\n').filter((line) => line.trim());
  if (!rows.length) throw new Error('The process list is empty');
  return rows.map((line) => {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s*(.*)$/.exec(
        line
      );
    if (!match) throw new Error(`Unreadable line in the process list: ${line}`);
    const [, pid, ppid, pgid, rss, time, started, command] = match;
    return {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      rssKb: Number(rss),
      cpu: cpuSeconds(time),
      started: started.replace(/\s+/g, ' '),
      command,
    };
  });
}

export function readProcesses() {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/bin/ps',
      PS_ARGUMENTS,
      { env: { LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => {
        if (error)
          return reject(
            new Error(`Cannot read the process list: ${error.message}`, { cause: error })
          );
        try {
          resolve(parseProcessList(stdout).filter((row) => row.pid !== child.pid));
        } catch (failure) {
          reject(failure);
        }
      }
    );
    child.stdin?.end();
  });
}

const keyOf = ({ pid, started }) => `${pid}@${started}`;

/**
 * The rows that belong to the run: known ones, their descendants, and members of a process group
 * led by one of them. `known` holds the keys of everything seen before.
 */
export function ownRows(rows, { runner, children, known }) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const own = new Set(
    rows.filter(
      (row) =>
        known.has(keyOf(row)) ||
        row.pid === runner ||
        // A child that was not seen yet still has the runner as its parent.
        (children.has(row.pid) && row.ppid === runner)
    )
  );
  // The pid of a group stays reserved while the group has members, so a leader that is alive and
  // not ours means that a foreign process received the pid later.
  const groups = new Set([...known].map((key) => Number(key.split('@')[0])));
  for (const row of own) groups.add(row.pid);
  groups.delete(runner);
  for (let size = -1; size !== own.size;) {
    size = own.size;
    for (const row of rows) {
      if (own.has(row)) continue;
      const parent = byPid.get(row.ppid);
      const leader = byPid.get(row.pgid);
      if (
        (parent && own.has(parent)) ||
        (row.pgid !== row.pid && groups.has(row.pgid) && (!leader || own.has(leader)))
      ) {
        own.add(row);
        groups.add(row.pid);
      }
    }
  }
  return [...own];
}

export class ProcessLedger {
  #children = new Map();
  #known = new Map();
  #timer = null;
  #sampling = null;
  #recordPath;
  #record;
  peakRssKb = 0;
  peakLoad = loadavg()[0];
  loadAtStart = loadavg()[0];
  samplingFailure = null;

  /** `recordPath` keeps the list of processes on disk for the case that the runner is killed. */
  constructor({ recordPath, record = {} } = {}) {
    this.#recordPath = recordPath;
    this.#record = record;
  }

  startSampling(everyMs = 1000) {
    const tick = async () => {
      try {
        await this.sample();
      } catch (error) {
        this.samplingFailure ??= error.message;
      }
      if (this.#timer !== null) this.#timer = setTimeout(tick, everyMs);
    };
    this.#timer = setTimeout(tick, 0);
  }

  stopSampling() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** One reading of the process list; readings never overlap. */
  async sample() {
    while (this.#sampling) await this.#sampling.catch(() => {});
    this.#sampling = this.#read();
    try {
      return await this.#sampling;
    } finally {
      this.#sampling = null;
    }
  }

  async #read() {
    const rows = ownRows(await readProcesses(), {
      runner: process.pid,
      children: new Set(this.#children.keys()),
      known: new Set(this.#known.keys()),
    });
    for (const row of rows) {
      const before = this.#known.get(keyOf(row));
      this.#known.set(keyOf(row), { ...row, cpu: Math.max(row.cpu, before?.cpu ?? 0) });
    }
    this.peakRssKb = Math.max(
      this.peakRssKb,
      rows.reduce((sum, row) => sum + row.rssKb, 0)
    );
    this.peakLoad = Math.max(this.peakLoad, loadavg()[0]);
    // A zombie has ended; only its parent has not asked for the exit code yet.
    const others = rows.filter(
      (row) => row.pid !== process.pid && !row.command.endsWith('<defunct>')
    );
    this.#writeRecord(rows);
    return others;
  }

  #writeRecord(rows) {
    if (!this.#recordPath) return;
    const processes = rows.map(({ pid, started, command }) => ({ pid, started, command }));
    writeFileSync(this.#recordPath, `${JSON.stringify({ ...this.#record, processes }, null, 2)}\n`);
  }

  forgetRecord() {
    this.#recordPath = undefined;
  }

  /** CPU time of the whole tree as sampled: work of a process after its last sample is missing. */
  get cpuSeconds() {
    return [...this.#known.values()].reduce((sum, row) => sum + row.cpu, 0);
  }

  /**
   * Starts a child in its own process group, with its output in a file and no input.
   * `stopSignals` are tried in this order when the child has to end.
   */
  start(
    name,
    command,
    args,
    { cwd, env, log, stopSignals = ['SIGTERM', 'SIGKILL'], group = true }
  ) {
    const output = openSync(log, 'a');
    let child;
    try {
      child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', output, output] });
    } finally {
      closeSync(output);
    }
    const entry = { name, child, pid: child.pid, stopSignals, group, log, ended: null };
    entry.exited = new Promise((resolve) => {
      const end = (result) => {
        entry.ended ??= result;
        resolve(entry.ended);
      };
      child.once('error', (error) => end({ code: null, signal: null, error }));
      child.once('exit', (code, signal) => end({ code, signal }));
    });
    if (child.pid) this.#children.set(child.pid, entry);
    return entry;
  }

  /** Ends one child that this ledger started, and waits until it is gone. */
  async stop(entry, graceMs = 8000) {
    if (!entry.pid) return true;
    for (const signal of entry.stopSignals) {
      if (entry.ended) break;
      send(entry.group ? -entry.pid : entry.pid, signal);
      await Promise.race([entry.exited, delay(graceMs)]);
    }
    return Boolean(entry.ended);
  }

  /**
   * Ends everything the run started, last started first, then every descendant that outlived its
   * parent. Returns the processes that are still there; an unreadable process list is an error,
   * never "nothing left".
   */
  async stopAll({ graceMs = 8000 } = {}) {
    // Descendants are remembered before their parents go away and take the link with them.
    await this.sample().catch(() => {});
    for (const entry of [...this.#children.values()].reverse()) await this.stop(entry, graceMs);
    let left = await this.sample();
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (!left.length) break;
      for (const row of left) send(row.pid, signal);
      const deadline = Date.now() + graceMs;
      while (left.length && Date.now() < deadline) {
        await delay(150);
        left = await this.sample();
      }
    }
    return left.map(({ pid, command }) => ({ pid, command }));
  }
}

function send(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
