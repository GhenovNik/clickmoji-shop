import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { PHASES, STEPS } from './plan.mjs';

/** A refusal: said before anything is created, exit code 2. */
export class Refusal extends Error {}

export const USAGE = `Usage: npm run shopper-journey -- [options]

Builds the commit HEAD in a private directory, walks the shopper's path in a phone-sized browser and
writes a recording, one snapshot per step and a step list.

  --output <dir>              parent directory of the results
                              (default ~/.local/share/dev-harness/artifacts/AGE-2024)
  --break <step>              negative control: make the request of one step fail
                              (${STEPS.join(', ')})
  --limit <phase>=<seconds>   change the time limit of a phase; may be repeated
                              (${Object.keys(PHASES).join(', ')})
  --cold                      download the dependencies again instead of using the package cache
  --help                      show this text`;

export function defaultOutput(home = homedir()) {
  return join(home, '.local/share/dev-harness/artifacts/AGE-2024');
}

export function parseOptions(argv, { home = homedir(), cwd = process.cwd() } = {}) {
  const options = {
    output: defaultOutput(home),
    breakStep: null,
    limits: { ...PHASES },
    cold: false,
    help: false,
  };
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const [name, inline] = splitOption(argv[index]);
    const value = () => {
      const text = inline ?? argv[++index];
      if (!text || (inline === undefined && text.startsWith('--')))
        throw new Refusal(`${name} needs a value`);
      return text;
    };
    if (name !== '--limit' && seen.has(name)) throw new Refusal(`${name} is given twice`);
    seen.add(name);
    if (name === '--output') options.output = resolve(cwd, value());
    else if (name === '--break') options.breakStep = knownStep(value());
    else if (name === '--limit') Object.assign(options.limits, parseLimit(value()));
    else if (name === '--cold' && inline === undefined) options.cold = true;
    else if (name === '--help' && inline === undefined) options.help = true;
    else throw new Refusal(`Unknown option: ${argv[index]}\n\n${USAGE}`);
  }
  return options;
}

function splitOption(argument) {
  const at = argument.startsWith('--') ? argument.indexOf('=') : -1;
  return at < 0 ? [argument] : [argument.slice(0, at), argument.slice(at + 1)];
}

function knownStep(name) {
  if (!STEPS.includes(name))
    throw new Refusal(`Unknown step: ${name}. The steps are ${STEPS.join(', ')}`);
  return name;
}

function parseLimit(text) {
  const match = /^([a-z]+)=(\d{1,5})$/.exec(text);
  if (!match || !Object.hasOwn(PHASES, match[1]) || Number(match[2]) < 1)
    throw new Refusal(
      `--limit takes <phase>=<whole seconds>, with a phase of ${Object.keys(PHASES).join(', ')}`
    );
  return { [match[1]]: Number(match[2]) };
}

/**
 * Git without the caller's configuration, and without writing to the checkout.
 * @returns {any}
 */
export function gitEnvironment(path = process.env.PATH ?? '') {
  return {
    PATH: path,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: gitEnvironment(),
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** The commit under test. Uncommitted tracked changes would make its SHA in the result a lie. */
export function readCommit(directory) {
  let root;
  let sha;
  let changes;
  try {
    root = git(directory, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
    sha = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    changes = git(root, ['status', '--porcelain', '--untracked-files=no']);
  } catch (error) {
    throw new Refusal(`Cannot read the Git checkout: ${firstLine(error)}`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Refusal('Cannot read the commit of HEAD');
  if (changes.trim())
    throw new Refusal(
      `Uncommitted changes to tracked files. The pass tests the commit HEAD, so commit first:\n${changes.trimEnd()}`
    );
  return { root: realpathSync(root), sha };
}

export function firstLine(error) {
  const text = String(error?.stderr || error?.message || error).trim();
  return text.split('\n')[0];
}

/** The path with every existing part resolved, so that a symlink cannot hide the repository. */
function realLocation(path) {
  let existing = path;
  const missing = [];
  while (!existsSync(existing)) {
    missing.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const real = realpathSync(existing);
  return { existing: real, full: join(real, ...missing) };
}

function isInside(path, parent) {
  const way = relative(parent, path);
  return way === '' || (!way.startsWith('..') && !isAbsolute(way));
}

/** Recordings never enter the repository: neither this checkout nor another worktree of it. */
export function checkOutput(output, root) {
  let place;
  try {
    place = realLocation(output);
    accessSync(place.existing, constants.W_OK);
  } catch (error) {
    throw new Refusal(`Cannot write results to ${output}: ${firstLine(error)}`);
  }
  let worktrees;
  try {
    worktrees = git(root, ['worktree', 'list', '--porcelain', '-z'])
      .split('\0')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    worktrees.push(
      git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '')
    );
  } catch (error) {
    throw new Refusal(`Cannot list the worktrees of the repository: ${firstLine(error)}`);
  }
  for (const directory of [root, ...worktrees]) {
    const real = existsSync(directory) ? realpathSync(directory) : directory;
    if (isInside(place.full, real))
      throw new Refusal(`The results must stay outside the repository: ${output} is in ${real}`);
  }
  return place.full;
}

/**
 * True when nobody else can replace a part of the path: every directory belongs to this user or to
 * root, and one that others may write to is sticky. Native modules refuse to load from any other
 * place, and a run keeps its keys there.
 */
export function isPrivatePath(path, user = process.getuid()) {
  for (let current = path; ; current = dirname(current)) {
    const { mode, uid } = statSync(current);
    if (uid !== user && uid !== 0) return false;
    if (mode & 0o022 && !(mode & 0o1000)) return false;
    if (current === dirname(current)) return true;
  }
}

/** Where the private directory of a run is made: the caller's TMPDIR if it is safe, else the system's. */
export function temporaryRoot(preferred = tmpdir(), system = systemTemporaryDirectory()) {
  for (const candidate of [preferred, system]) {
    try {
      const real = realpathSync(candidate);
      accessSync(real, constants.W_OK);
      // NODE_OPTIONS, which carries the network guard, splits at spaces.
      if (!/\s/.test(real) && isPrivatePath(real)) return real;
    } catch {
      // Not usable; the next one.
    }
  }
  throw new Refusal(`No private temporary directory: tried ${preferred} and ${system}`);
}

function systemTemporaryDirectory() {
  if (process.platform !== 'darwin') return '/tmp';
  return execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], {
    env: {},
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
}
