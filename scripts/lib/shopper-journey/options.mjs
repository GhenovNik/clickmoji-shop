import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PHASES, STEPS } from './plan.mjs';

/** A refusal, including loss of the output volume before publication: exit code 2. */
export class Refusal extends Error {}

const VOLUME = '/Volumes/980proData';
const TEMP = join(VOLUME, 'devdisk/tmp');
const SHOTS = join(TEMP, 'shots-AGE-2024-');

export const USAGE = `Usage: npm run shopper-journey -- [options]

Builds the commit HEAD in a private directory, walks the shopper's path in a phone-sized browser and
writes a recording, one snapshot per step and a step list. An automatic reader starts it with Node
directly and checks the result afterwards; see TESTING_GUIDE.md.

  --output <dir>              parent directory of the results
                              (default ${SHOTS}<random>, new per run on the 980 Pro)
  --break <step>              negative control: make the request of one step fail
                              (${STEPS.join(', ')})
  --limit <phase>=<seconds>   change the time limit of a phase; may be repeated
                              (${Object.keys(PHASES).join(', ')})
  --cold                      download the dependencies again instead of using the package cache
  --check                     run nothing; exit 0 only when the directory given to --output holds
                              exactly one run of HEAD, and that run is complete and passed
  --help                      show this text`;

function directoryDevice(path) {
  const info = lstatSync(path);
  if (!info.isDirectory()) throw new Error(`${path} is not a directory`);
  return info.dev;
}

function volumeDevice(device, path, expected) {
  try {
    const disk = device(VOLUME);
    if (disk === device(dirname(VOLUME))) throw new Error(`${VOLUME} is not mounted`);
    if (expected !== undefined && disk !== expected) throw new Error(`${VOLUME} changed devices`);
    if (isInside(path, TEMP) && (device(dirname(TEMP)) !== disk || device(TEMP) !== disk))
      throw new Error(`${TEMP} is on a different volume`);
    return disk;
  } catch (error) {
    throw new Refusal(`Connect the 980 Pro or specify --output: ${firstLine(error)}`);
  }
}

export function shotsPrefix(device = directoryDevice) {
  volumeDevice(device, TEMP);
  return SHOTS;
}

export function defaultOutput(device = directoryDevice) {
  return shotsPrefix(device) + randomUUID();
}

export function parseOptions(argv, { cwd = process.cwd(), device = directoryDevice } = {}) {
  const options = {
    output: '',
    breakStep: null,
    limits: { ...PHASES },
    cold: false,
    check: false,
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
    else if (name === '--check' && inline === undefined) options.check = true;
    else if (name === '--help' && inline === undefined) options.help = true;
    else throw new Refusal(`Unknown option: ${argv[index]}\n\n${USAGE}`);
  }
  if (options.check && !options.help) {
    if (!seen.has('--output')) throw new Refusal('--check needs --output: the directory to check');
    const extra = [...seen].find((name) => !['--check', '--output'].includes(name));
    if (extra) throw new Refusal(`${extra} belongs to a run; --check runs nothing`);
  }
  if (!options.help && !seen.has('--output')) options.output = defaultOutput(device);
  if (!options.help && !options.check && isInside(options.output, VOLUME)) {
    options.volume = { device, disk: volumeDevice(device, options.output) };
  }
  return options;
}

/** Pin the nearest existing directory before the walk, including the guide's mktemp directory. */
export function guardOutput(output, volume) {
  if (!volume && !isInside(output, VOLUME)) return;
  const { device, disk } = volume ?? {
    device: directoryDevice,
    disk: volumeDevice(directoryDevice, output),
  };
  let root;
  let inode;
  return (path) => {
    volumeDevice(device, output, disk);
    try {
      root ??= realLocation(output).existing;
      const info = lstatSync(root);
      inode ??= info.ino;
      if (info.ino !== inode || device(root) !== disk || (path && device(path) !== disk))
        throw new Error('the output directory changed');
      return root;
    } catch (error) {
      throw new Refusal(`Lost the 980 Pro output at ${output}: ${firstLine(error)}`);
    }
  };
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
  return { root: realpathSync.native(root), sha };
}

export function firstLine(error) {
  const text = String(error?.stderr || error?.message || error).trim();
  return text.split('\n')[0];
}

/**
 * The path with every existing part resolved, so that a symlink cannot hide the repository. Only a
 * confirmed absence counts as missing: a link that leads nowhere or a part that cannot be read is
 * an error.
 */
function realLocation(path) {
  let existing = path;
  const missing = [];
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  const real = realpathSync.native(existing);
  if (!statSync(real).isDirectory()) throw new Error(`${real} is not a directory`);
  return { existing: real, full: join(real, ...missing) };
}

function isInside(path, parent) {
  const way = relative(parent, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** The same directory can have several names that no symlink explains, as with macOS firmlinks. */
function isBelowSameDirectory(path, parent) {
  const wanted = statSync(parent, { bigint: true });
  for (let current = path; ; current = dirname(current)) {
    const { dev, ino } = statSync(current, { bigint: true });
    if (dev === wanted.dev && ino === wanted.ino) return true;
    if (current === dirname(current)) return false;
  }
}

/** This checkout, every other worktree and the common Git directory. */
function repositoryDirectories(root) {
  try {
    const worktrees = git(root, ['worktree', 'list', '--porcelain', '-z'])
      .split('\0')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return [root, ...worktrees, common.replace(/\n$/, '')];
  } catch (error) {
    throw new Refusal(`Cannot list the worktrees of the repository: ${firstLine(error)}`);
  }
}

/**
 * Recordings never enter the repository. With `sha`, the place where the run is published,
 * `<output>/<sha>`, is checked too: it can be a link of its own.
 */
export function checkOutput(output, root, sha = '') {
  const directories = repositoryDirectories(root);
  const places = [output, join(output, sha)].map((path) => {
    try {
      const place = realLocation(path);
      accessSync(place.existing, constants.W_OK);
      for (const directory of directories) {
        // A worktree that was deleted by hand is still registered; its name stays taken.
        const exists = lstatSync(directory, { throwIfNoEntry: false }) !== undefined;
        const real = exists ? realpathSync.native(directory) : directory;
        if (isInside(place.full, real) || (exists && isBelowSameDirectory(place.existing, real)))
          throw new Refusal(`The results must stay outside the repository: ${path} is in ${real}`);
      }
      return place.full;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(`Cannot write results to ${path}: ${firstLine(error)}`);
    }
  });
  return places[0];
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
