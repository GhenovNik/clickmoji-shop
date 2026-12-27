// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkResult } from './check.mjs';
import { gitEnvironment, parseOptions, Refusal } from './options.mjs';
import { RESULT_SCHEMA, snapshotName, STEPS, VIDEO_FILE } from './plan.mjs';

const command = join(process.cwd(), 'scripts/shopper-journey.mjs');
const RUN = '20261223T100000Z-abcdef';
let base: string;
let repo: string;
let sha: string;
let output: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
    cwd: repo,
    env: gitEnvironment(),
    encoding: 'utf8',
  }).trim();

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'journey-check-')));
  repo = join(base, 'repo');
  output = join(base, 'output');
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(join(repo, 'file.txt'), 'one\n');
  git('add', 'file.txt');
  git('commit', '-qm', 'first');
  sha = git('rev-parse', 'HEAD');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

type Result = Record<string, any>;
const passed = (run = RUN): Result => ({
  schema: RESULT_SCHEMA,
  run,
  sha,
  outcome: 'passed',
  failure: null,
  negativeControl: null,
  steps: STEPS.map((name) => ({ name, status: 'passed', snapshot: snapshotName(name) })),
  database: { status: 'passed' },
  video: { status: 'made', file: VIDEO_FILE },
  network: { downloads: [], refused: [] },
  cleanup: [],
});

/** Writes a finished run; `change` damages the facts in result.json. */
function publish(change: (result: Result) => void = () => {}, run = RUN) {
  const directory = join(output, sha, run);
  mkdirSync(directory, { recursive: true });
  for (const file of [VIDEO_FILE, ...STEPS.map(snapshotName)])
    writeFileSync(join(directory, file), 'content');
  const result = passed(run);
  change(result);
  writeFileSync(join(directory, 'result.json'), JSON.stringify(result));
  return directory;
}
const verdict = () => checkResult({ output, sha }).problem;

describe('the check of a finished result', () => {
  it('is green for one ordinary passed run of the commit', () => {
    const directory = publish();
    expect(checkResult({ output, sha })).toEqual({ problem: null, directory });
  });

  it('says that there is no result, and which other commits have one', () => {
    expect(verdict()).toMatch(/there is no result for the commit/);
    mkdirSync(output);
    expect(verdict()).toMatch(/there is no result for the commit/);
    mkdirSync(join(output, 'f'.repeat(40)));
    expect(verdict()).toMatch(/there is no result for the commit .*only for f{40}/);
    mkdirSync(join(output, sha));
    expect(verdict()).toMatch(/there is no result for the commit/);
  });

  it('does not take an unreadable place for an empty one', () => {
    writeFileSync(output, '');
    expect(verdict()).toMatch(/cannot be read/);
    rmSync(output);
    publish();
    chmodSync(join(output, sha), 0o000);
    try {
      // The administrator reads everything; for everybody else this is not "no result".
      if (process.getuid!() !== 0) expect(verdict()).toMatch(/cannot be read/);
    } finally {
      chmodSync(join(output, sha), 0o755);
    }
  });

  it('is red for two runs, an unfinished run and anything else beside the run', () => {
    publish();
    publish(undefined, '20261223T110000Z-123456');
    expect(verdict()).toMatch(/2 entries instead of one run/);
    rmSync(join(output, sha), { recursive: true });
    mkdirSync(join(output, sha, `.${RUN}.partial`), { recursive: true });
    expect(verdict()).toMatch(/unfinished/);
    publish();
    expect(verdict()).toMatch(/unfinished/);
    rmSync(join(output, sha), { recursive: true });
    mkdirSync(join(output, sha));
    writeFileSync(join(output, sha, RUN), '');
    expect(verdict()).toMatch(/not a directory/);
    rmSync(join(output, sha, RUN));
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), join(output, sha, RUN));
    expect(verdict()).toMatch(/not a directory/);
  });

  const step = (result: Result, name: string) =>
    result.steps.find((entry: Result) => entry.name === name);

  it.each<[string, (result: Result) => void, RegExp]>([
    ['another schema', (r) => (r.schema = 1), /schema/],
    ['another SHA', (r) => (r.sha = 'e'.repeat(40)), /another commit/],
    ['a short SHA', (r) => (r.sha = r.sha.slice(0, 12)), /another commit/],
    ['the facts of another run', (r) => (r.run = 'other'), /another run/],
    [
      'a noticed negative control',
      (r) => {
        r.negativeControl = { step: 'shop', noticed: true };
        r.outcome = 'failed';
      },
      /negative control/,
    ],
    [
      'a failed run',
      (r) => {
        r.outcome = 'failed';
        r.failure = { step: 'shop', reason: 'no tick\nmore' };
      },
      /failed at step shop: no tick$/,
    ],
    ['a failed run without a reason', (r) => (r.outcome = 'failed'), /outcome/],
    ['a passed run with a failure', (r) => (r.failure = { phase: 'x', reason: 'y' }), /failed at/],
    ['a failed step', (r) => (step(r, 'list').status = 'failed'), /list/],
    ['a step that did not run', (r) => (step(r, 'history').status = 'not run'), /history/],
    ['a missing step', (r) => r.steps.pop(), /history/],
    ['a duplicated step', (r) => r.steps.push({ ...r.steps[0] }), /register.*2 times/],
    ['a step instead of another', (r) => (r.steps[1] = { ...r.steps[0] }), /register.*2 times/],
    ['an unknown step', (r) => r.steps.push({ name: 'pay', status: 'passed' }), /pay/],
    [
      'the snapshot of another step',
      (r) => (step(r, 'list').snapshot = snapshotName('shop')),
      /snapshot of the step list/,
    ],
    ['a step without a snapshot', (r) => delete step(r, 'shop').snapshot, /snapshot.*shop/],
    ['a failed database check', (r) => (r.database.status = 'failed'), /database/],
    ['a refused connection', (r) => (r.network.refused = ['x:1']), /refused.*x:1/],
    ['something left behind', (r) => (r.cleanup = ['process 5']), /left behind.*process 5/],
    ['no recording', (r) => (r.video = { status: 'failed', reason: 'x' }), /recording/],
    ['a recording elsewhere', (r) => (r.video.file = '../../journey.mp4'), /recording/],
  ])('is red for %s', (_, change, reason) => {
    publish(change);
    expect(verdict()).toMatch(reason);
  });

  it('is red for every missing field that it judges', () => {
    for (const field of Object.keys(passed())) {
      publish((result) => delete result[field]);
      expect(verdict(), field).not.toBeNull();
    }
    for (const [outer, inner] of [
      ['database', 'status'],
      ['video', 'status'],
      ['video', 'file'],
      ['network', 'refused'],
    ]) {
      publish((result) => delete result[outer][inner]);
      expect(verdict(), `${outer}.${inner}`).not.toBeNull();
    }
    for (const value of [null, 'text', 5, [], {}]) {
      publish((result) => (result.steps = value));
      expect(verdict(), `steps ${JSON.stringify(value)}`).not.toBeNull();
      publish((result) => (result.steps = [value]));
      expect(verdict(), `a step ${JSON.stringify(value)}`).not.toBeNull();
    }
  });

  it('is red for a result.json that is missing, cut off, of another kind or a pipe', () => {
    const file = join(publish(), 'result.json');
    truncateSync(file, 20);
    expect(verdict()).toMatch(/result\.json cannot be read/);
    for (const text of ['', 'null', '[]', '"passed"']) {
      writeFileSync(file, text);
      expect(verdict(), text).toMatch(/result\.json/);
    }
    rmSync(file);
    expect(verdict()).toMatch(/result\.json is missing/);
    // Opening a pipe would wait for ever.
    execFileSync('mkfifo', [file]);
    expect(verdict()).toMatch(/result\.json is not a file/);
  });

  it('is red for each recording or snapshot that is missing, empty or only a link', () => {
    const directory = publish();
    for (const name of [VIDEO_FILE, ...STEPS.map(snapshotName)]) {
      const file = join(directory, name);
      truncateSync(file, 0);
      expect(verdict()).toContain(`${name} is empty`);
      rmSync(file);
      expect(verdict()).toContain(`${name} is missing`);
      symlinkSync(join(directory, 'result.json'), file);
      expect(verdict()).toContain(`${name} is not a file`);
      rmSync(file);
      writeFileSync(file, 'content');
    }
    expect(verdict()).toBeNull();
  });
});

describe('the command --check', () => {
  // Only Git is on the PATH: no PostgreSQL, no ffmpeg, no npm, no browser.
  const run = (...args: string[]) => {
    const bin = join(base, 'bin');
    mkdirSync(bin, { recursive: true });
    const found = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
    if (!readdirSync(bin).length) symlinkSync(found, join(bin, 'git'));
    const result = spawnSync(process.execPath, [command, '--check', ...args], {
      cwd: repo,
      env: { NODE_ENV: 'test', PATH: bin, HOME: join(base, 'home'), TMPDIR: base },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { code: result.status, text: result.stdout + result.stderr };
  };

  it('ends with 0 only for a green result and creates nothing', () => {
    expect(run('--output', output)).toEqual({
      code: 1,
      text: expect.stringMatching(/NOT GREEN: there is no result/),
    });
    expect(readdirSync(base).sort()).toEqual(['bin', 'repo']);
    const directory = publish();
    const green = run('--output', output);
    expect(green.text).toContain(`GREEN ${sha}`);
    expect(green.text).toContain(directory);
    expect(green.code).toBe(0);
    rmSync(join(directory, VIDEO_FILE));
    expect(run('--output', output)).toEqual({
      code: 1,
      text: expect.stringContaining(`NOT GREEN: ${VIDEO_FILE} is missing`),
    });
  });

  it('looks for HEAD, not for the commit that was tested before', () => {
    publish();
    git('commit', '-q', '--allow-empty', '-m', 'second');
    expect(run('--output', output)).toEqual({
      code: 1,
      text: expect.stringMatching(/NOT GREEN: there is no result/),
    });
  });

  it('refuses a check without a named place or together with options of a run', () => {
    expect(run()).toEqual({ code: 2, text: expect.stringMatching(/--check needs --output/) });
    for (const extra of [['--break', 'shop'], ['--cold'], ['--limit', 'walk=5']])
      expect(() => parseOptions(['--check', '--output', 'x', ...extra])).toThrow(Refusal);
    expect(parseOptions(['--check', '--output', '/x'])).toMatchObject({
      check: true,
      output: '/x',
    });
    expect(parseOptions(['--output', '/x']).check).toBe(false);
  });
});
