// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkOutput,
  gitEnvironment,
  isPrivatePath,
  parseOptions,
  readCommit,
  Refusal,
  temporaryRoot,
} from './options.mjs';
import { PLAYWRIGHT } from './plan.mjs';
import { browserDirectory, findTools } from './tools.mjs';

const command = join(process.cwd(), 'scripts/shopper-journey.mjs');
let base: string;
let repo: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
    cwd,
    env: gitEnvironment(),
    encoding: 'utf8',
  });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'journey-preflight-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'file.txt'), 'one\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '-qm', 'first');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('options', () => {
  it('has defaults, and accepts every option in both spellings', () => {
    const mounted = { device: (path: string) => (path === '/Volumes' ? 1 : 2) };
    const plain = parseOptions([], mounted);
    expect(plain).toMatchObject({ breakStep: null, cold: false });
    const next = parseOptions([], mounted);
    for (const { output } of [plain, next])
      expect(output).toMatch(/^\/Volumes\/980proData\/devdisk\/tmp\/shots-AGE-2024-[^/]+$/);
    expect(next.output).not.toBe(plain.output);
    const options = parseOptions(
      ['--output=out', '--break', 'shop', '--limit', 'build=5', '--limit=walk=7', '--cold'],
      { cwd: '/work' }
    );
    expect(options).toMatchObject({ output: '/work/out', breakStep: 'shop', cold: true });
    expect(options.limits).toMatchObject({ build: 5, walk: 7, install: plain.limits.install });
  });

  it('refuses a missing 980 Pro or an ordinary directory standing in for the mount', () => {
    const missing = () => {
      throw new Error('ENOENT');
    };
    for (const device of [missing, () => 1]) {
      expect(() => parseOptions([], { device })).toThrow(Refusal);
      expect(() => parseOptions([], { device })).toThrow(/980 Pro.*--output/);
    }
    expect(parseOptions(['--output', 'out'], { device: missing, cwd: '/work' }).output).toBe(
      '/work/out'
    );
    expect(parseOptions(['--help'], { device: missing }).help).toBe(true);
  });

  it.each([
    [['--break', 'pay'], /Unknown step: pay/],
    [['--break'], /needs a value/],
    [['--break', '--cold'], /needs a value/],
    [['--break=shop', '--break=list'], /given twice/],
    [['--limit', 'build=0'], /--limit takes/],
    [['--limit', 'toString=5'], /--limit takes/],
    [['--fast'], /Unknown option/],
    [['--cold=no'], /Unknown option/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseOptions(argv)).toThrow(message);
    expect(() => parseOptions(argv)).toThrow(Refusal);
  });
});

describe('the commit and the place of the results', () => {
  it('reads HEAD, and refuses uncommitted tracked changes but not untracked files', () => {
    writeFileSync(join(repo, 'untracked.txt'), 'x');
    const commit = readCommit(repo);
    expect(commit).toEqual({ root: repo, sha: git(repo, 'rev-parse', 'HEAD').trim() });
    writeFileSync(join(repo, 'file.txt'), 'two\n');
    expect(() => readCommit(repo)).toThrow(/Uncommitted changes[\s\S]*file\.txt/);
    git(repo, 'add', 'file.txt');
    expect(() => readCommit(repo)).toThrow(/Uncommitted changes/);
    // Broken by itself: from a plain directory Git would go up to a repository around TMPDIR.
    const broken = join(base, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, '.git'), `gitdir: ${join(base, 'nowhere')}\n`);
    expect(() => readCommit(broken)).toThrow(/Cannot read the Git checkout/);
  });

  it('refuses results in the checkout, behind a symlink and in another worktree', () => {
    const other = join(base, 'other');
    git(repo, 'worktree', 'add', '-q', other);
    symlinkSync(join(repo), join(base, 'link'));
    for (const place of [repo, join(repo, 'a/b'), join(base, 'link/deep/er'), join(other, 'x')])
      expect(() => checkOutput(place, repo), place).toThrow(/outside the repository/);
    expect(checkOutput(join(base, 'repo-results/new'), repo)).toBe(join(base, 'repo-results/new'));
    expect(existsSync(join(base, 'repo-results'))).toBe(false);
  });

  it('judges a name that begins with two dots by its place, not by its spelling', () => {
    const other = join(base, 'other');
    git(repo, 'worktree', 'add', '-q', other);
    for (const directory of [repo, other])
      for (const name of ['..evidence', '..evidence/deep', '...', '..a/../..b'])
        expect(() => checkOutput(join(directory, name), repo), name).toThrow(
          /outside the repository/
        );
    // Real neighbours, also one that begins with two dots itself.
    for (const name of ['results', '..results'])
      expect(checkOutput(join(repo, '..', name), repo)).toBe(join(base, name));
    expect(readdirSync(repo).sort()).toEqual(['.git', 'file.txt']);
    expect(readdirSync(other).sort()).toEqual(['.git', 'file.txt']);
    expect(readdirSync(base).sort()).toEqual(['other', 'repo']);
  });

  it('refuses the common Git directory, also when it lies outside every worktree', () => {
    const work = join(base, 'work');
    const store = join(base, 'store');
    git(base, 'clone', '-q', '--separate-git-dir', store, repo, work);
    for (const place of [store, join(store, '..results'), join(store, 'a/b')])
      expect(() => checkOutput(place, work), place).toThrow(/outside the repository/);
    expect(checkOutput(join(base, 'store-results'), work)).toBe(join(base, 'store-results'));
  });

  it('refuses a nested symlink that leads back, also at the place of the commit', () => {
    const sha = git(repo, 'rev-parse', 'HEAD').trim();
    const results = join(base, 'results');
    mkdirSync(join(results, 'deep'), { recursive: true });
    mkdirSync(join(repo, 'inner'));
    symlinkSync(join(repo, 'inner'), join(results, 'deep/back'));
    expect(() => checkOutput(join(results, 'deep/back/new'), repo, sha)).toThrow(
      /outside the repository/
    );
    expect(checkOutput(results, repo, sha)).toBe(results);
    symlinkSync('deep/back', join(results, sha));
    expect(() => checkOutput(results, repo, sha)).toThrow(/outside the repository/);
    expect(readdirSync(join(repo, 'inner'))).toEqual([]);
  });

  it('finds the repository behind another spelling of its name', (context) => {
    // Only where the file system itself treats both spellings as one directory, as on macOS.
    if (!existsSync(join(base, 'REPO'))) return context.skip();
    expect(() => checkOutput(join(base, 'REPO/results'), repo)).toThrow(/outside the repository/);
  });

  it('finds the repository behind another mount name of the same directory', (context) => {
    // macOS shows the data volume at / and at /System/Volumes/Data, without a symlink.
    const own = realpathSync(mkdtempSync('/tmp/journey-'));
    try {
      const other = join('/System/Volumes/Data', own);
      if (!existsSync(other)) return context.skip();
      git(own, 'init', '-q');
      expect(() => checkOutput(join(other, 'results'), own)).toThrow(/outside the repository/);
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  it('refuses a place that cannot become a directory before the work, not after it', () => {
    symlinkSync(join(repo, 'nowhere'), join(base, 'dangling'));
    writeFileSync(join(base, 'file'), '');
    for (const place of ['dangling', 'dangling/x', 'file', 'file/x'])
      expect(() => checkOutput(join(base, place), repo), place).toThrow(/Cannot write results/);
  });

  it.each([
    ['uncommitted changes', ['--output', '../out'], /Uncommitted changes/],
    ['an output inside the repository', ['--output', 'inside'], /outside the repository/],
    ['an output that only looks outside', ['--output', '..evidence'], /outside the repository/],
    ['an unknown step', ['--break', 'pay'], /Unknown step/],
    ['missing tools', ['--output', '../out'], /Missing on this machine[\s\S]*ffmpeg and ffprobe/],
  ])('the command refuses %s with exit code 2 and creates nothing', (what, args, message) => {
    if (what.startsWith('uncommitted')) writeFileSync(join(repo, 'file.txt'), 'two\n');
    const temporary = join(base, 'tmp');
    const home = join(base, 'home');
    const bin = join(base, 'bin');
    for (const directory of [temporary, home, bin]) mkdirSync(directory);
    symlinkSync(
      execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(),
      join(bin, 'git')
    );
    const run = spawnSync(process.execPath, [command, ...args], {
      cwd: repo,
      env: { NODE_ENV: 'test', PATH: bin, HOME: home, TMPDIR: temporary },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.stderr).toMatch(message);
    expect(run.status).toBe(2);
    expect(readdirSync(temporary)).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(repo).sort()).toEqual(['.git', 'file.txt']);
  });

  it('makes private directories only where nobody else can replace them', () => {
    const open = join(base, 'open');
    mkdirSync(join(open, 'inner'), { recursive: true });
    chmodSync(open, 0o777);
    expect(isPrivatePath(join(open, 'inner'))).toBe(false);
    chmodSync(open, 0o1777);
    expect(isPrivatePath(open)).toBe(isPrivatePath(base));
    chmodSync(open, 0o777);
    expect(() => temporaryRoot(join(open, 'inner'), join(base, 'absent'))).toThrow(Refusal);
  });
});

describe('tools', () => {
  const fake = (directory: string, name: string, output: string) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, name), `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
  };
  const setup = ({ postgres = '17.4', encoders = ' V....D libx264 H.264 ' } = {}) => {
    const bin = join(base, 'tools');
    for (const name of ['npm', 'git', 'tar', 'ffprobe']) fake(bin, name, 'x');
    fake(bin, 'ffmpeg', encoders);
    for (const name of ['initdb', 'postgres', 'psql'])
      fake(bin, name, `${name} (PostgreSQL) ${postgres}`);
    const browsers = join(base, 'browsers');
    const shell = join(browsers, `chromium_headless_shell-${PLAYWRIGHT.chromiumHeadlessShell}`);
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, 'INSTALLATION_COMPLETE'), '');
    return { root: process.cwd(), path: bin, browsers, postgresDirectories: [] };
  };

  it('accepts a complete machine', () => {
    const place = setup();
    expect(findTools(place)).toMatchObject({
      initdb: join(place.path, 'initdb'),
      browsers: place.browsers,
    });
  });

  it('names every missing tool at once, each with its install command', () => {
    const search = () =>
      findTools({
        root: process.cwd(),
        path: join(base, 'nothing'),
        browsers: join(base, 'nothing'),
        nodeVersion: '20.11.0',
        postgresDirectories: [],
      });
    expect(search).toThrow(Refusal);
    for (const what of [/Node\.js 22/, /npm/, /git/, /PostgreSQL 17/, /ffmpeg/, /Chromium/])
      expect(search).toThrow(what);
    expect(search).toThrow(`npx playwright@${PLAYWRIGHT.version} install chromium`);
  });

  it('does not accept another PostgreSQL, an ffmpeg without H.264 or another Playwright', () => {
    expect(() => findTools(setup({ postgres: '16.9' }))).toThrow(/PostgreSQL 17/);
    expect(() => findTools(setup({ encoders: ' V....D mpeg4 ' }))).toThrow(/libx264/);
    writeFileSync(
      join(repo, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/playwright-core': { version: '9.9.9' } } })
    );
    expect(() => findTools({ ...setup(), root: repo })).toThrow(/9\.9\.9/);
  });

  it('looks for the browser where Playwright does', () => {
    expect(browserDirectory({ PLAYWRIGHT_BROWSERS_PATH: '/b' }, '/h')).toBe('/b');
    expect(browserDirectory({}, '/h')).toMatch(/^\/h\/.*ms-playwright$/);
  });
});
