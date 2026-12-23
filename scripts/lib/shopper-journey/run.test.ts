// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkResult } from './check.mjs';
import { gitEnvironment } from './options.mjs';
import { NETWORK_SCOPE, PHASES, RELOADED_STEPS, STEPS } from './plan.mjs';
import { delay } from './processes.mjs';
import { judge, readSteps, renderReport } from './report.mjs';
import { checkServerIdentity, freePort, startOnFreePort } from './services.mjs';
import { checkProbe, frameScript, shownFrames, topLevelBoxes } from './video.mjs';

const moduleUrl = (name: string) =>
  JSON.stringify(
    pathToFileURL(join(process.cwd(), `scripts/lib/shopper-journey/${name}.mjs`)).href
  );
let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'journey-run-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('a whole run that ends early', () => {
  // The real run in a process of its own, with a stand-in for one tool.
  const start = (initdb: string, limits: Partial<typeof PHASES> = {}) => {
    const repo = join(base, 'repo');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], {
        env: gitEnvironment(),
        encoding: 'utf8',
      }).trim();
    for (const name of ['repo', 'tmp', 'results']) mkdirSync(join(base, name));
    git('init', '-q');
    writeFileSync(join(repo, 'file.txt'), 'x');
    git('add', 'file.txt');
    git('commit', '-qm', 'first');
    const tool = join(base, 'initdb');
    writeFileSync(tool, `#!/bin/sh\n${initdb}\n`, { mode: 0o755 });
    const input = {
      options: { breakStep: null, cold: true, limits: { ...PHASES, ...limits } },
      commit: { root: repo, sha: git('rev-parse', 'HEAD') },
      output: join(base, 'results/new/AGE-2024'),
      temporary: join(base, 'tmp'),
      tools: {
        node: process.execPath,
        git: 'git',
        tar: 'tar',
        initdb: tool,
        path: process.env.PATH,
        versions: {},
      },
    };
    const code = `
      import { Cancelled, runJourney } from ${moduleUrl('run')};
      const cancelled = { signal: null };
      cancelled.promise = new Promise((_, reject) => {
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
          if (cancelled.signal) return;
          cancelled.signal = signal;
          reject(new Cancelled());
        });
      });
      cancelled.promise.catch(() => {});
      const result = await runJourney({ ...${JSON.stringify(input)}, cancelled, say: console.log });
      console.log('RESULT ' + JSON.stringify(result));
      process.exit(0);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    const ended = new Promise<string>((resolve) => child.once('close', () => resolve(output)));
    return {
      child,
      until: async (text: string) => {
        for (let round = 0; round < 200 && !output.includes(text); round++) await delay(50);
        expect(output).toContain(text);
      },
      result: async () => JSON.parse(/RESULT (.*)/.exec(await ended)![1]),
    };
  };
  const pidOf = (file: string) => Number(readFileSync(join(base, file), 'utf8'));
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('is red, names the phase, keeps a short diagnosis and leaves nothing', async () => {
    const result = await start('echo "initdb: no space for a cluster" >&2; exit 3').result();
    expect(result.outcome).toBe('failed');
    expect(result.failure).toEqual({ phase: 'database', reason: 'initdb ended with exit code 3' });
    expect(result.steps).toEqual(STEPS.map((name) => ({ name, status: 'not run' })));
    expect(result.video.reason).toMatch(/failed in the phase database before the first step/);
    expect(result.network).toMatchObject(NETWORK_SCOPE);
    expect(result.observations.visitorNavigation).toEqual(
      RELOADED_STEPS.map((step) => ({
        step,
        status: 'incomplete',
        reason: 'the pass did not reach this reload',
      }))
    );
    // The check reads what a real run wrote, not only what check.test.ts makes up.
    const output = join(base, 'results/new/AGE-2024');
    expect(checkResult({ output, sha: result.sha }).problem).toMatch(/failed at phase database/);
    expect(readdirSync(result.directory).sort()).toEqual([
      'diagnosis.txt',
      'result.json',
      'result.md',
    ]);
    expect(readFileSync(join(result.directory, 'diagnosis.txt'), 'utf8')).toContain('no space');
    expect(readdirSync(join(base, 'tmp'))).toEqual([]);
  }, 30_000);

  it('ends a phase at its time limit in the same way', async () => {
    const run = start(`echo $$ > ${join(base, 'pid')}; exec sleep 60`, { database: 1 });
    const result = await run.result();
    expect(result.failure).toEqual({
      phase: 'database',
      reason: 'did not finish in its limit of 1 seconds',
    });
    expect(isAlive(pidOf('pid'))).toBe(false);
    expect(readdirSync(join(base, 'tmp'))).toEqual([]);
  }, 30_000);

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'leaves nothing after %s, also with a second signal during the cleanup',
    async (signal) => {
      expect(constants.signals[signal]).toBeGreaterThan(0);
      // The tool ignores SIGTERM, so the cleanup lasts long enough for the second signal.
      const run = start(
        `trap '' TERM; echo $$ > ${join(base, 'pid')}; echo started; while :; do sleep 0.2; done`
      );
      await run.until('database …');
      for (let round = 0; round < 100 && !existsSync(join(base, 'pid')); round++) await delay(50);
      run.child.kill(signal);
      await run.until(`${signal}: stopping`);
      run.child.kill('SIGINT');
      run.child.kill('SIGTERM');
      expect(await run.result()).toBeNull();
      expect(isAlive(pidOf('pid'))).toBe(false);
      expect(readdirSync(join(base, 'tmp'))).toEqual([]);
      expect(readdirSync(join(base, 'results'))).toEqual([]);
    },
    40_000
  );
});

describe('own servers', () => {
  let stranger: Server;
  let port: number;
  beforeEach(async () => {
    stranger = createServer((_, response) => response.end('[{"id":"somebody-else"}]'));
    await new Promise<void>((resolve) => stranger.listen(0, '127.0.0.1', resolve));
    port = (stranger.address() as AddressInfo).port;
  });
  afterEach(() => void stranger.close());

  // Binds for real, so a taken port is reported by the system and not by a stand-in.
  const launch = (candidate: number) =>
    new Promise<{ server: Server } | null>((resolve, reject) => {
      const server = createServer();
      server.once('error', (error: NodeJS.ErrnoException) =>
        error.code === 'EADDRINUSE' ? resolve(null) : reject(error)
      );
      server.listen(candidate, '127.0.0.1', () => resolve({ server }));
    });

  it('takes the next port when a stranger got the first one between choice and start', async () => {
    const next = await freePort();
    const ports = [port, next];
    const started = await startOnFreePort({
      name: 'server',
      launch,
      pickPort: async () => ports.shift()!,
    });
    expect(started).toMatchObject({ port: next, taken: [port] });
    started.server.close();
  });

  it('fails with the reason when every port is taken, and passes other errors on', async () => {
    const pickPort = async () => port;
    await expect(startOnFreePort({ name: 'server', launch, pickPort })).rejects.toThrow(
      /every chosen port was taken/
    );
    await expect(
      startOnFreePort({
        name: 'server',
        pickPort,
        launch: async () => {
          throw new Error('broken build');
        },
      })
    ).rejects.toThrow('broken build');
  });

  it('does not accept the answer of a stranger', async () => {
    const files = join(base, '.next/static/BUILD');
    mkdirSync(files, { recursive: true });
    writeFileSync(join(base, '.next/BUILD_ID'), 'BUILD');
    writeFileSync(join(files, '_buildManifest.js'), 'own');
    const check = () =>
      checkServerIdentity({
        origin: `http://127.0.0.1:${port}`,
        workspace: base,
        categoryId: 'mine',
      });
    await expect(check()).rejects.toThrow(/does not serve the build of this run/);
    writeFileSync(join(files, '_buildManifest.js'), '[{"id":"somebody-else"}]');
    await expect(check()).rejects.toThrow(/does not use the database of this run/);
  });
});

describe('verdict', () => {
  const step = (name: string, status: string, extra = {}) => ({
    type: 'step',
    step: name,
    status,
    at: 1000,
    ...extra,
  });
  const passed = (names = STEPS) =>
    names.flatMap((name) => [step(name, 'started'), step(name, 'passed', { snapshot: 's.png' })]);
  const good = () => ({
    steps: readSteps(passed()),
    phaseFailure: null,
    database: { status: 'passed' },
    video: { status: 'made' },
    refused: [] as string[],
    cleanup: [] as string[],
    breakStep: null as string | null,
  });

  it('names the failed step and marks the later ones as not run', () => {
    const red = `${String.fromCharCode(27)}[31mno list${String.fromCharCode(27)}[39m`;
    const steps = readSteps([
      ...passed(['register']),
      step('list', 'started'),
      step('list', 'failed', { reason: red, snapshot: '2-list.png' }),
    ]);
    expect(steps.map(({ status }) => status)).toEqual([
      'passed',
      'failed',
      ...Array(4).fill('not run'),
    ]);
    const failure = { phase: 'walk', reason: 'playwright ended with exit code 1' };
    expect(judge({ ...good(), steps, phaseFailure: failure })).toEqual({
      step: 'list',
      reason: 'no list',
    });
  });

  it('treats a step without an end as failed', () => {
    const steps = readSteps([...passed(['register']), step('list', 'started')], 'time limit');
    expect(steps[1]).toMatchObject({ status: 'failed', reason: 'time limit' });
  });

  it('names the time limit before what the step noticed of it', () => {
    const events = [
      ...passed(['register']),
      step('list', 'started'),
      step('list', 'failed', { reason: 'browser closed' }),
    ];
    const steps = readSteps(events, 'over', 'the walk did not finish');
    expect(steps[1].reason).toBe('the walk did not finish\nbrowser closed');
  });

  it('refuses a step that is not in the plan', () => {
    expect(() => readSteps([step('pay', 'started')])).toThrow(/unknown step/);
  });

  it('is green only when everything exists', () => {
    expect(judge(good())).toBeNull();
    expect(judge({ ...good(), refused: ['127.0.0.1:1'] })).toMatchObject({ phase: 'network' });
    expect(judge({ ...good(), database: null })).toMatchObject({ phase: 'database check' });
    expect(judge({ ...good(), video: { status: 'failed', reason: 'no codec' } })).toEqual({
      phase: 'video',
      reason: 'no codec',
    });
    expect(judge({ ...good(), cleanup: ['process 5'] })).toMatchObject({ phase: 'cleanup' });
    expect(judge({ ...good(), steps: readSteps([]) })).toMatchObject({ step: 'register' });
    const noSnapshot = readSteps(passed().map((event) => ({ ...event, snapshot: undefined })));
    expect(judge({ ...good(), steps: noSnapshot })).toMatchObject({ step: 'register' });
  });

  it('is red when nobody noticed the broken request', () => {
    expect(judge({ ...good(), breakStep: 'shop' })).toMatchObject({
      step: 'shop',
      reason: expect.stringContaining('did not notice'),
    });
  });

  it('is told to a person', () => {
    const text = renderReport({
      outcome: 'failed',
      failure: { step: 'shop', reason: 'no tick\nmore' },
      negativeControl: { step: 'shop', brokenRequests: 2, noticed: true },
      sha: 'abc',
      run: 'r',
      startedAt: 't',
      catalogue: 'synthetic',
      video: { status: 'failed', reason: 'no codec' },
      database: { status: 'not run' },
      steps: readSteps(passed()),
      network: { downloads: [], refused: ['x:1'] },
      phases: [{ name: 'walk', status: 'failed', seconds: 3 }],
      measurements: {},
      versions: {},
      cleanup: [],
    });
    for (const part of ['Failed at step shop: no tick', 'Negative control', 'none: no codec'])
      expect(text).toContain(part);
    expect(text).toContain('refused connections: x:1');
    expect(text).toContain('email: off');
  });
});

describe('the report about connections', () => {
  const report = (network: { downloads: string[]; refused: string[] }) =>
    renderReport({
      outcome: 'passed',
      steps: [],
      video: { status: 'none' },
      database: { status: 'passed' },
      phases: [],
      measurements: {},
      versions: {},
      cleanup: [],
      observations: { visitorNavigation: [{ step: 'shop', status: 'not seen' }] },
      network,
    });

  it('names what was observed and what was not, also when nothing was refused', () => {
    const text = report({ downloads: [], refused: [] });
    expect(text).toContain(
      '- observed: connections of Node processes; HTTP(S) and WebSocket of the page\n' +
        '- not observed: connections of native programs and native modules\n' +
        '- permitted downloads: none among the observed\n' +
        '- refused connections: none among the observed\n'
    );
    expect(text).not.toMatch(/outside traffic/i);
    expect(text).toContain('- step shop: not seen\n');
  });

  it('lists downloads and refusals', () => {
    const text = report({ downloads: ['a:443', 'b:443'], refused: ['x:1'] });
    expect(text).toContain('- permitted downloads: a:443, b:443\n- refused connections: x:1\n');
  });
});

describe('recording', () => {
  it('shows every frame until the next one and the last until the end', () => {
    const script = frameScript(
      [
        { file: '000001.jpg', at: 1000 },
        { file: '000002.jpg', at: 1500 },
      ],
      4500
    );
    expect(script.split('\n').slice(1, 5)).toEqual([
      "file '000001.jpg'",
      'duration 0.500000',
      "file '000002.jpg'",
      'duration 3.000000',
    ]);
    expect(() => frameScript([], 1)).toThrow(/no frame/);
    expect(() => frameScript([{ file: '../x.jpg', at: 1 }], 2)).toThrow(/usable/);
  });

  it('puts a frame that arrived late in its place and refuses a clock that was set back', () => {
    const frame = (number: number, at: number) => ({ file: `${number}.jpg`, at });
    const late = [frame(1, 1000), frame(2, 1033), frame(3, 1016), frame(4, 2000)];
    expect(shownFrames(late).map(({ file }) => file)).toEqual(['1.jpg', '3.jpg', '2.jpg', '4.jpg']);
    expect(shownFrames([frame(1, 5), frame(2, 5)])).toEqual([frame(2, 5)]);
    expect(() => frameScript([frame(1, 5000), frame(2, 3000)], 9000)).toThrow(/2000 ms too early/);
  });

  it('reads the order of the boxes and refuses a cut file', () => {
    const box = (type: string, body: number) => {
      const bytes = Buffer.alloc(8 + body);
      bytes.writeUInt32BE(8 + body, 0);
      bytes.write(type, 4, 'latin1');
      return bytes;
    };
    const file = Buffer.concat([box('ftyp', 8), box('moov', 20), box('mdat', 30)]);
    expect(topLevelBoxes(file)).toEqual(['ftyp', 'moov', 'mdat']);
    expect(() => topLevelBoxes(file.subarray(0, file.length - 1))).toThrow(/cut off/);
  });

  it('accepts only what an iPhone plays', () => {
    const stream = {
      codec_type: 'video',
      codec_name: 'h264',
      pix_fmt: 'yuv420p',
      width: 750,
      height: 1624,
    };
    const probe = (change = {}, duration = '30.1') => ({
      streams: [{ ...stream, ...change }],
      format: { duration },
    });
    expect(checkProbe(probe(), 30)).toMatchObject({ width: 750, seconds: 30.1 });
    for (const wrong of [
      probe({ codec_name: 'vp9' }),
      probe({ pix_fmt: 'yuv444p' }),
      probe({ width: 375 }),
      probe({}, '12'),
      probe({}, 'N/A'),
      { streams: [], format: {} },
    ])
      expect(() => checkProbe(wrong, 30)).toThrow();
  });
});
