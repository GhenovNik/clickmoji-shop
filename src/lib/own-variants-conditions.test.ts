// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// The commands of docs/ops.md that stand before switching own variants on (AGE-1980), taken from the
// text and run on invented answers: `vercel`, `gh`, `curl` and `ps` are replaced, git is real.
const OPS = readFileSync('docs/ops.md', 'utf8');
function command(number: number) {
  const parts = OPS.split(`\`\`\`sh\n# own variants condition ${number}\n`);
  expect(parts).toHaveLength(2);
  return parts[1].split('\n```')[0];
}

const DEPLOYED = 'd'.repeat(40);
const HOUR = 60 * 60 * 1000;
let root: string;
let bin: string;
let repo: string;
let merge: string;

const git = (...args: string[]) => {
  const run = spawnSync(
    'git',
    ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', ...args],
    {
      encoding: 'utf8',
    }
  );
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
};
/** `answers`: the output for the first pattern that the arguments match; no match is a failure. */
function tool(name: string, answers: [pattern: string, output: string][]) {
  const cases = answers.map(
    ([pattern, output]) => `*'${pattern}'*) cat <<'END'\n${output}\nEND\n;;`
  );
  writeFileSync(
    path.join(bin, name),
    `#!/bin/sh\ncase "$*" in\n${cases.join('\n')}\n*) exit 1 ;;\nesac\n`,
    { mode: 0o755 }
  );
}
const gh = (status = 'ahead') =>
  tool('gh', [
    ['pr view', merge],
    ['compare', status],
  ]);
function ask(number: number) {
  const { status, stdout } = spawnSync('/bin/bash', ['-c', command(number)], {
    env: {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: root,
      NODE_ENV: 'test',
    },
    encoding: 'utf8',
  });
  return `${status} ${stdout.trim()}`;
}

describe('the conditions of switching own variants on', () => {
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'own-variants-'));
    bin = path.join(root, 'bin');
    repo = path.join(root, 'Projects/clickmoji-shop');
    mkdirSync(bin);
    mkdirSync(repo, { recursive: true });
    git('init', '-q', '-b', 'master');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '-q', '--allow-empty', '-m', 'before');
    git('commit', '-q', '--allow-empty', '-m', 'merge');
    merge = git('rev-parse', 'HEAD');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  beforeEach(() => gh());

  const current = (rest: object = {}) =>
    JSON.stringify({
      id: 'dpl_now',
      projectId: 'prj_1',
      readyState: 'READY',
      target: 'production',
      ready: Date.now() - 3 * HOUR,
      meta: { githubCommitSha: DEPLOYED },
      ...rest,
    });

  describe('1: the deployed site', () => {
    const alias = (rest: object = {}) =>
      JSON.stringify({ deploymentId: 'dpl_now', createdAt: Date.now() - 2 * HOUR, ...rest });
    const vercel = (deployment = current(), its = alias()) =>
      tool('vercel', [
        ['/v13/deployments/', deployment],
        ['/v4/aliases/', its],
      ]);

    it('says yes with the time when older requests are over', () => {
      const createdAt = Date.now() - 2 * HOUR;
      vercel(current(), alias({ createdAt }));
      const over = new Date(createdAt + HOUR / 2).toISOString();
      expect(ask(1)).toBe(
        `0 YES: the site runs ${DEPLOYED}, which contains ${merge}; older requests are over since ${over}`
      );
    });

    it('waits thirty minutes after the last change of the address', () => {
      vercel(current(), alias({ updatedAt: Date.now() - HOUR / 3 }));
      expect(ask(1)).toMatch(/^1 NO: requests of the version before may run until /);
    });

    it('says no for an older version and for whatever it does not understand', () => {
      vercel();
      gh('behind');
      expect(ask(1)).toMatch(/^1 NO: .*does not contain/);
      gh('');
      expect(ask(1)).toMatch(/^1 NO: /);
      gh();
      for (const [deployment, its] of [
        [current({ readyState: 'ERROR' })],
        [current({ target: null })],
        [current({ meta: {} })],
        [current({ ready: undefined })],
        ['<html>'],
        ['{}'],
        [current(), '{}'],
        [current(), alias({ deploymentId: 'dpl_other' })],
        [current(), alias({ createdAt: undefined })],
      ] as [string, string?][]) {
        vercel(deployment, its);
        expect(ask(1), `${deployment} ${its}`).toMatch(/^1 NO: /);
      }
      tool('vercel', []);
      expect(ask(1)).toMatch(/^1 NO: /);
    });
  });

  describe('2: the other deployments', () => {
    const page = (key: string, rows: object[], next: number | null = null) =>
      JSON.stringify({ [key]: rows, pagination: { count: rows.length, next } });
    const old = { uid: 'dpl_old', url: 'old.vercel.app', readyState: 'READY' };
    const older = { uid: 'dpl_older', url: 'older.vercel.app', readyState: 'READY' };
    const now = { uid: 'dpl_now', url: 'now.vercel.app', readyState: 'READY' };
    const aliases = [
      { alias: 'clickmoji-shop.vercel.app', deploymentId: 'dpl_now' },
      { alias: 'branch.vercel.app', deploymentId: 'dpl_old' },
    ];
    const vercel = (more: object[] = []) =>
      tool('vercel', [
        ['/v13/deployments/', current()],
        ['until=7', page('deployments', [older])],
        ['/v7/deployments', page('deployments', [now, old, ...more], 7)],
        ['/v4/aliases', page('aliases', aliases)],
      ]);
    const CLOSED = '401||';
    const curl = (answers: Record<string, string> = {}) =>
      tool('curl', [
        ...Object.entries(answers).map(([host, out]) => [`//${host}/`, out] as [string, string]),
        ['old', CLOSED],
        ['branch', '302|https://vercel.com/sso-api?url=x|'],
      ]);

    it('says yes when every other address is closed, on every page of the list', () => {
      vercel([{ uid: 'dpl_bad', url: 'bad.vercel.app', readyState: 'ERROR' }]);
      curl({ 'older.vercel.app': '404||DEPLOYMENT_NOT_FOUND' });
      expect(ask(2)).toBe('0 YES: none of 3 other addresses can be opened');
    });

    it.each(['200||', '404||', '401 ', '302|https://elsewhere.test/|', '500||', '000||'])(
      'names an address that answers %s',
      (answer) => {
        vercel();
        curl({ 'older.vercel.app': answer });
        expect(ask(2)).toBe('1 NO: can be opened: older.vercel.app');
        curl({ 'branch.vercel.app': answer });
        expect(ask(2)).toBe('1 NO: can be opened: branch.vercel.app');
      }
    );

    it('says no for a deployment that is being built and for an unknown answer', () => {
      curl();
      vercel([{ uid: 'dpl_new', url: 'new.vercel.app', readyState: 'BUILDING' }]);
      expect(ask(2)).toBe('1 NO: a deployment is not finished: new.vercel.app');
      vercel();
      tool('curl', []);
      expect(ask(2)).toBe('1 NO: the deployments are unknown');
      for (const answers of [
        [],
        [['/v13/', '{}']],
        [['/v13/', current()]],
        [
          ['/v13/', current()],
          ['/v7/', '{"error":{}}'],
        ],
      ] as [string, string][][]) {
        tool('vercel', answers);
        expect(ask(2)).toBe('1 NO: the deployments are unknown');
      }
    });
  });

  describe('3: the checkouts and the tools', () => {
    const ps = (...running: string[]) =>
      tool('ps', [['command=', ['/sbin/launchd', ...running].join('\n')]]);

    it('says yes for a clean checkout with the merge and no running tool', () => {
      ps('node scripts/backup/run.mjs', 'vim docs/ops.md');
      expect(ask(3)).toBe(`0 YES: the checkouts contain ${merge} and no catalogue tool is running`);
    });

    it('says no while a tool runs or when the programs are unknown', () => {
      for (const running of [
        'node /x/node_modules/.bin/tsx scripts/catalog-cleanup.ts --apply',
        'node --import tsx scripts/db-transfer.ts import-to-local',
        'bash scripts/emoji-rebuild-all.sh',
      ]) {
        ps(running);
        expect(ask(3)).toBe('1 NO: a catalogue tool is running');
      }
      tool('ps', []);
      expect(ask(3)).toBe('1 NO: the running programs are unknown');
    });

    it('says no for an older or a changed checkout', () => {
      ps();
      mkdirSync(path.join(repo, 'scripts'), { recursive: true });
      writeFileSync(path.join(repo, 'scripts/catalog-cleanup.ts'), 'changed');
      expect(ask(3)).toMatch(/^1 NO: .*has local changes$/);
      rmSync(path.join(repo, 'scripts'), { recursive: true });
      git('checkout', '-q', '--detach', 'HEAD~1');
      expect(ask(3)).toMatch(/^1 NO: .*does not contain/);
      git('checkout', '-q', 'master');
      tool('gh', []);
      expect(ask(3)).toMatch(/^1 NO: the merge of PR #\d+ is unknown$/);
    });
  });
});
