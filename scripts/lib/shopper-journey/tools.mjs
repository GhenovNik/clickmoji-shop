import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { firstLine, Refusal } from './options.mjs';
import { PLAYWRIGHT } from './plan.mjs';

const POSTGRES_MAJOR = 17;
/** The oldest Node that the locked dependencies of the build and of the walk accept. */
const NODE_MINIMUM = [22, 19];

const POSTGRES_DIRECTORIES = [
  '/opt/homebrew/opt/postgresql@17/bin',
  '/usr/local/opt/postgresql@17/bin',
  '/usr/lib/postgresql/17/bin',
];

const MAC = process.platform === 'darwin';
const INSTALL = {
  node: 'nvm install 24, or brew install node@24',
  npm: 'install Node.js, which brings npm',
  git: MAC ? 'xcode-select --install' : 'sudo apt-get install git',
  tar: MAC ? 'part of macOS: /usr/bin/tar' : 'sudo apt-get install tar',
  postgres: MAC
    ? 'brew install postgresql@17'
    : 'sudo apt-get install postgresql-17 postgresql-client-17',
  ffmpeg: MAC ? 'brew install ffmpeg' : 'sudo apt-get install ffmpeg',
  chromium: `npx playwright@${PLAYWRIGHT.version} install chromium`,
};

function onPath(name, path) {
  for (const directory of path.split(delimiter)) {
    if (!directory.startsWith('/')) continue;
    const file = join(directory, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

function output(file, args) {
  return execFileSync(file, args, {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Where Playwright keeps its browsers, by the rules of Playwright itself.
 * @param {Record<string, string | undefined>} environment
 */
export function browserDirectory(environment = process.env, home = homedir()) {
  const chosen = environment.PLAYWRIGHT_BROWSERS_PATH;
  if (chosen && chosen !== '0') return chosen;
  return MAC
    ? join(home, 'Library/Caches/ms-playwright')
    : join(environment.XDG_CACHE_HOME || join(home, '.cache'), 'ms-playwright');
}

/**
 * Finds the tools the run does not install by itself. Every missing one is reported together with
 * the command that installs it, before anything is created.
 */
export function findTools({
  root,
  path = process.env.PATH ?? '',
  browsers = browserDirectory(),
  nodeVersion = process.versions.node,
  postgresDirectories = POSTGRES_DIRECTORIES,
}) {
  const missing = [];
  const need = (what, install) => missing.push(`- ${what}\n    install: ${install}`);

  const [major, minor] = nodeVersion.split('.').map(Number);
  if (major < NODE_MINIMUM[0] || (major === NODE_MINIMUM[0] && minor < NODE_MINIMUM[1]))
    need(`Node.js ${NODE_MINIMUM.join('.')} or newer (this is ${nodeVersion})`, INSTALL.node);

  const simple = {};
  for (const name of ['npm', 'git', 'tar']) {
    simple[name] = onPath(name, path);
    if (!simple[name]) need(name, INSTALL[name]);
  }

  let postgres = null;
  let postgresVersion = null;
  const directories = [dirname(onPath('initdb', path) ?? '/none/initdb'), ...postgresDirectories];
  for (const directory of directories) {
    const files = ['initdb', 'postgres', 'psql'].map((name) => onPath(name, directory));
    if (files.includes(null)) continue;
    try {
      const versions = files.map((file) => output(file, ['--version']).trim());
      if (versions.every((text) => new RegExp(`\\) ${POSTGRES_MAJOR}\\.\\d+`).test(text))) {
        postgres = directory;
        postgresVersion = versions[1];
        break;
      }
    } catch {
      // A broken installation counts as a missing one.
    }
  }
  if (!postgres) need(`PostgreSQL ${POSTGRES_MAJOR} (initdb, postgres, psql)`, INSTALL.postgres);

  const ffmpeg = onPath('ffmpeg', path);
  const ffprobe = onPath('ffprobe', path);
  let ffmpegVersion = null;
  if (!ffmpeg || !ffprobe) need('ffmpeg and ffprobe', INSTALL.ffmpeg);
  else {
    try {
      ffmpegVersion = output(ffmpeg, ['-version']).split('\n')[0];
      if (!/ libx264 /.test(output(ffmpeg, ['-hide_banner', '-encoders'])))
        need('ffmpeg with the H.264 encoder libx264', INSTALL.ffmpeg);
    } catch (error) {
      need(`a working ffmpeg (${firstLine(error)})`, INSTALL.ffmpeg);
    }
  }

  const chromium = join(
    browsers,
    `chromium_headless_shell-${PLAYWRIGHT.chromiumHeadlessShell}`,
    'INSTALLATION_COMPLETE'
  );
  if (!existsSync(chromium))
    need(`Chromium of Playwright ${PLAYWRIGHT.version} in ${browsers}`, INSTALL.chromium);

  if (missing.length) throw new Refusal(`Missing on this machine:\n${missing.join('\n')}`);

  checkPlaywrightPin(root);
  const node = realpathSync(process.execPath);
  return {
    node,
    ...simple,
    initdb: join(postgres, 'initdb'),
    postgres: join(postgres, 'postgres'),
    psql: join(postgres, 'psql'),
    ffmpeg,
    ffprobe,
    browsers,
    path: [
      ...new Set([dirname(node), dirname(simple.npm), '/usr/bin', '/bin', '/usr/sbin', '/sbin']),
    ].join(delimiter),
    versions: { node: nodeVersion, postgres: postgresVersion, ffmpeg: ffmpegVersion },
  };
}

function checkPlaywrightPin(root) {
  let locked;
  try {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    locked = lock.packages['node_modules/playwright-core'].version;
  } catch (error) {
    throw new Refusal(`Cannot read the Playwright version in package-lock.json: ${error.message}`);
  }
  if (locked !== PLAYWRIGHT.version)
    throw new Refusal(
      `package-lock.json has Playwright ${locked}, but scripts/lib/shopper-journey/plan.mjs names ${PLAYWRIGHT.version}. Update PLAYWRIGHT there.`
    );
}
