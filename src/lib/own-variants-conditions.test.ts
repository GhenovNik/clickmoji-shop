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
/** What a tool that does not simply print and succeed does; `status` is an exit code or a signal. */
type Failure = { stdout?: string; stderr?: string; status: number | 'TERM' | 'when stopped' };
/** `answers`: the output for the first pattern that the arguments match; no match is a failure. */
function tool(name: string, answers: [pattern: string, output: string | Failure][]) {
  const cases = answers.map(([pattern, output]) => {
    if (typeof output === 'string') return `*'${pattern}'*) cat <<'END'\n${output}\nEND\n;;`;
    const { stdout = '', stderr = '', status } = output;
    if (status === 'when stopped') {
      // Answers, does not end, and when it is told to stop ends as if by itself.
      return `*'${pattern}'*) trap 'exit 1' TERM; printf %s '${stderr}' >&2; while :; do sleep 0.05; done ;;`;
    }
    const end = status === 'TERM' ? 'kill -TERM $$' : `exit ${status}`;
    return `*'${pattern}'*) printf %s '${stdout}'; printf %s '${stderr}' >&2; ${end} ;;`;
  });
  writeFileSync(
    path.join(bin, name),
    `#!/bin/sh\necho "$*" >> '${path.join(root, `${name}.calls`)}'\ncase "$*" in\n${cases.join('\n')}\n*) exit 1 ;;\nesac\n`,
    { mode: 0o755 }
  );
}
const gh = (status = 'ahead') =>
  tool('gh', [
    ['pr view', merge],
    ['compare', status],
  ]);
/** `closedAt`: what the curator puts between the quotes of the second command. */
function ask(number: number, closedAt = '', edit = (text: string) => text) {
  const text = edit(command(number)).replace("CLOSED_AT=''", () => `CLOSED_AT='${closedAt}'`);
  const { status, stdout } = spawnSync('/bin/bash', ['-c', text], {
    env: {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: root,
      NODE_ENV: 'test',
    },
    encoding: 'utf8',
    // A command without an end is a failure of the test and not a wait.
    timeout: 20_000,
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
      url: 'now.vercel.app',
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
    /** What the real rows say twice or in every list; a case can say it otherwise. */
    const common = (row: Record<string, unknown>) => ({
      projectId: 'prj_1',
      ...('uid' in row && { id: row.uid, state: row.readyState }),
      ...('deploymentId' in row && { deployment: { id: row.deploymentId } }),
      ...row,
    });
    const page = (key: string, rows: unknown[], next: unknown = null, more: object = {}) =>
      JSON.stringify({
        [key]: rows.map((row) => (row && typeof row === 'object' ? common({ ...row }) : row)),
        pagination: { count: rows.length, next, ...more },
      });
    const old = { uid: 'dpl_old', url: 'old.vercel.app', readyState: 'READY' };
    const older = { uid: 'dpl_older', url: 'older.vercel.app', readyState: 'READY' };
    const now = { uid: 'dpl_now', url: 'now.vercel.app', readyState: 'READY' };
    const aliases = [
      { alias: 'clickmoji-shop.vercel.app', deploymentId: 'dpl_now' },
      { alias: 'branch.vercel.app', deploymentId: 'dpl_old' },
    ];
    const STANDARD = { ssoProtection: { deploymentType: 'all_except_custom_domains' } };
    const SITE = { name: 'clickmoji-shop.vercel.app' };
    const project = (its: object) => JSON.stringify({ id: 'prj_1', ...STANDARD, ...its });
    const vercel = (
      more: object[] = [],
      project: object = STANDARD,
      domains: string[] = [],
      byId: [string, string | Failure][] = []
    ) =>
      tool('vercel', [
        ...byId,
        ['/v13/deployments/', current()],
        ['until=7', page('deployments', [older])],
        ['/v7/deployments', page('deployments', [now, old, ...more], 7)],
        ['/v4/aliases', page('aliases', aliases)],
        [
          '/domains',
          page(
            'domains',
            ['clickmoji-shop.vercel.app', ...domains].map((name) => ({ name }))
          ),
        ],
        ['/v9/projects/prj_1', JSON.stringify({ id: 'prj_1', ...project })],
      ]);
    const UNKNOWN = '1 NO: the deployments are unknown';
    const CLOSED = '302|https://vercel.com/sso-api?url=x|';
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    /** The seconds of a time as the curator writes it. */
    const closedAt = `${minutesAgo(31).slice(0, 19)}Z`;
    const over = new Date(Date.parse(closedAt) + HOUR / 2).toISOString();
    const check = (time = closedAt, edit?: (text: string) => string) => ask(2, time, edit);
    /** Like the real one, without a line break at the end. */
    const curl = (answers: Record<string, string> = {}) =>
      tool(
        'curl',
        [
          ...Object.entries(answers).map(([host, out]) => [`//${host}/`, out]),
          ['old', CLOSED],
          ['branch', CLOSED],
        ].map(([pattern, stdout]) => [pattern, { stdout, status: 0 }])
      );

    it('says yes when every other address is closed, on every page of the list', () => {
      vercel([{ uid: 'dpl_bad', url: 'bad.vercel.app', readyState: 'ERROR' }]);
      curl({ 'older.vercel.app': '404||DEPLOYMENT_NOT_FOUND', 'bad.vercel.app': CLOSED });
      expect(check()).toBe(
        `0 YES: all 4 other addresses are closed; their requests are over since ${over}`
      );
    });

    it.each(['ERROR', 'CANCELED', 'DELETED'])(
      'asks the address of a deployment that is %s like any other',
      (readyState) => {
        vercel([{ uid: 'dpl_bad', url: 'bad.vercel.app', readyState }]);
        curl({ 'older.vercel.app': CLOSED, 'bad.vercel.app': '200||' });
        expect(check()).toBe('1 NO: not known to be closed: bad.vercel.app');
      }
    );

    it('waits thirty minutes after the last closing', () => {
      vercel();
      curl();
      expect(check(minutesAgo(29).replace(/\.\d+/, ''))).toMatch(
        /^1 NO: requests of the last closed address may run until /
      );
    });

    it.each([
      ['', 'no time'],
      ['yes', 'a word'],
      ['2026-12-01', 'a day'],
      ['2026-12-01T10:00:00', 'no zone'],
      ['2026-02-30T10:00:00Z', 'no such day'],
      ['2026-12-01T25:00:00Z', 'no such hour'],
      ['2999-12-01T10:00:00Z', 'a time to come'],
    ])('says no for the closing time «%s»: %s', (time) => {
      vercel();
      curl();
      expect(check(time)).toBe(
        '1 NO: the time of the last closing is missing, wrong or still to come'
      );
    });

    it.each([
      '200||',
      '403||',
      '404||',
      '302|https://elsewhere.test/|',
      '302|https://vercel.com/sso-api.elsewhere|',
      '500||',
      '000||',
      'nonsense',
      '',
      // Every field in its place, and nothing beside or around it.
      '302|https://vercel.com/sso-api?url=x',
      '302|https://vercel.com/sso-api?url=x||',
      '302|https://vercel.com/sso-api?url=x|GONE',
      '302|https://vercel.com/sso-api?url=x |',
      '401|',
      '401|||',
      '401|https://elsewhere.test/|',
      '401||GONE',
      '404||DEPLOYMENT_NOT_FOUND|',
      '404|https://elsewhere.test/|DEPLOYMENT_NOT_FOUND',
      '410|https://elsewhere.test/|DEPLOYMENT_DELETED',
      '404||DEPLOYMENT_NOT_FOUND ',
      ' 404||DEPLOYMENT_NOT_FOUND',
      '404||DEPLOYMENT_NOT_FOUND\n',
    ])('names an address that answers %s', (answer) => {
      vercel();
      curl({ 'older.vercel.app': answer });
      expect(check()).toBe('1 NO: not known to be closed: older.vercel.app');
      curl({ 'branch.vercel.app': answer });
      expect(check()).toBe('1 NO: not known to be closed: branch.vercel.app');
    });

    it('takes a 401 for a closing only where the settings of the project protect the address', () => {
      const NO = '1 NO: not known to be closed: branch.vercel.app';
      curl({ 'branch.vercel.app': '401||' });
      for (const project of [
        {},
        { ssoProtection: null },
        { ssoProtection: { deploymentType: 'preview' } },
        { ssoProtection: { deploymentType: 'something new' } },
      ]) {
        vercel([], project);
        expect(check(), JSON.stringify(project)).toBe(NO);
      }
      // Standard protection leaves the domains of the project open.
      vercel([], STANDARD, ['branch.vercel.app']);
      expect(check()).toBe(NO);
      vercel();
      expect(check()).toMatch(/^0 YES: /);
      vercel([], { ssoProtection: { deploymentType: 'all' } }, ['branch.vercel.app']);
      expect(check()).toMatch(/^0 YES: /);
    });

    describe('an address that answers 410 GONE', () => {
      // The answers of `vercel api /v13/deployments/<id> --raw`, as Vercel CLI 54.4.1 gives them.
      const HINT =
        '<claude-code-hint v="1" type="plugin" value="vercel@claude-plugins-official" />';
      const NOT_FOUND = '\nError: Deployment not found (404)\n';
      const removed: Failure = { stderr: NOT_FOUND, status: 1 };
      const GONE = '410||GONE';
      const NO = '1 NO: not known to be closed: branch.vercel.app';
      /** The space ends the id: `dpl_old` is not `dpl_older`. */
      const about = (id: string, answer: string | Failure): [string, string | Failure] => [
        `/v13/deployments/${id} `,
        answer,
      ];

      it.each([
        ['alias', 'branch.vercel.app', 'dpl_old'],
        ['deployment', 'older.vercel.app', 'dpl_older'],
      ])('is closed when the deployment of this %s is not found', (_, host, id) => {
        curl({ 'older.vercel.app': CLOSED, [host]: GONE });
        for (const stderr of [NOT_FOUND, `${HINT}${NOT_FOUND}`, `${HINT}\n${NOT_FOUND}`]) {
          vercel([], STANDARD, [], [about(id, { stderr, status: 1 })]);
          expect(check(), stderr).toMatch(/^0 YES: all 3 other addresses are closed/);
        }
        // Another deployment that is not found says nothing about this one.
        const other = id === 'dpl_old' ? 'dpl_older' : 'dpl_old';
        vercel([], STANDARD, [], [about(other, removed)]);
        expect(check()).toBe(`1 NO: not known to be closed: ${host}`);
      });

      it.each<[string, string | Failure]>([
        ['the deployment exists', JSON.stringify({ id: 'dpl_old' })],
        ['no network', { stderr: '\nError: request to https://x failed, reason: \n', status: 1 }],
        ['401', { stderr: '\nError: Not authorized (401)\n', status: 1 }],
        ['403', { stderr: '\nError: Not authorized (403)\n', status: 1 }],
        ['429', { stderr: '\nError: Too many requests (429)\n', status: 1 }],
        ['500', { stderr: '\nError: Internal server error (500)\n', status: 1 }],
        ['another 404', { stderr: '\nError: Project not found (404)\n', status: 1 }],
        ['a longer text', { stderr: `\nError: x${NOT_FOUND}`, status: 1 }],
        ['the text inside a line', { stderr: `x ${NOT_FOUND.trim()} x`, status: 1 }],
        ['the text after a tab', { stderr: `\t${NOT_FOUND.trim()}\n`, status: 1 }],
        ['the text before a carriage return', { stderr: `${NOT_FOUND.trim()}\r\n`, status: 1 }],
        ['only the hint', { stderr: `${HINT}\n`, status: 1 }],
        ['no text', { status: 1 }],
        ['a stop before the end', { stderr: NOT_FOUND, status: 'TERM' }],
        ['another exit code', { stderr: NOT_FOUND, status: 2 }],
        ['a success', { stderr: NOT_FOUND, status: 0 }],
        ['an output', { stdout: '{}', stderr: NOT_FOUND, status: 1 }],
        ['the text on stdout', { stdout: NOT_FOUND, status: 1 }],
      ])('is not closed when the question about the deployment ends with: %s', (_, answer) => {
        curl({ 'older.vercel.app': CLOSED, 'branch.vercel.app': GONE });
        vercel([], STANDARD, [], [about('dpl_old', answer)]);
        expect(check()).toBe(NO);
      });

      it.each([
        undefined,
        null,
        '',
        'dpl_',
        'old',
        'dpl_old/x',
        'dpl_old?x=1',
        'x dpl_old',
        'prj_1',
      ])(
        'is not closed when the id is %j, though Vercel finds no such deployment',
        (deploymentId) => {
          curl({ 'older.vercel.app': CLOSED, 'gone.vercel.app': GONE });
          const rows = [...aliases, { alias: 'gone.vercel.app', deploymentId }];
          const site = about('clickmoji-shop.vercel.app', current());
          const list: [string, string] = ['/v4/aliases', page('aliases', rows)];
          vercel([], STANDARD, [], [site, ['/v13/deployments/', removed], list]);
          expect(check()).toBe(UNKNOWN);
        }
      );

      it.each([
        '404||GONE',
        '200||GONE',
        '500||GONE',
        '410||',
        '410||OTHER',
        '410||GONE_X',
        '410|GONE|',
        '410||GONE|',
        '410||GONE ',
        '410|https://elsewhere.test/|GONE',
      ])('is the only one that is asked about: %s stays open', (answer) => {
        curl({ 'older.vercel.app': CLOSED, 'branch.vercel.app': answer });
        vercel([], STANDARD, [], [about('dpl_old', removed)]);
        expect(check()).toBe(NO);
      });

      it.each([[['dpl_gone']], [7], [{ id: 'dpl_gone' }]])(
        'is not closed when the id is no text but %j',
        (id) => {
          const site = about('clickmoji-shop.vercel.app', current());
          const all: [string, Failure] = ['/v13/deployments/', removed];
          curl({ 'older.vercel.app': CLOSED, 'gone.vercel.app': GONE });
          const alias = { alias: 'gone.vercel.app', deploymentId: id };
          vercel(
            [],
            STANDARD,
            [],
            [site, all, ['/v4/aliases', page('aliases', [...aliases, alias])]]
          );
          expect.soft(check(), 'alias').toBe(UNKNOWN);
          const deployment = { uid: id, url: 'gone.vercel.app', readyState: 'READY' };
          vercel([deployment], STANDARD, [], [site, all]);
          expect.soft(check(), 'deployment').toBe(UNKNOWN);
        }
      );

      it('is not closed when the time is up, though the question ends with the right answer', () => {
        curl({ 'older.vercel.app': CLOSED, 'branch.vercel.app': GONE });
        vercel([], STANDARD, [], [about('dpl_old', { ...removed, status: 'when stopped' })]);
        const shorter = (text: string) => {
          const parts = text.split('timeout: 60_000');
          expect(parts, 'the time limit in the command').toHaveLength(2);
          return parts.join('timeout: 1_000');
        };
        expect(check(closedAt, shorter)).toBe(NO);
      });

      it('is the only one that costs a question', () => {
        const calls = path.join(root, 'vercel.calls');
        const asked = () => readFileSync(calls, 'utf8').match(/\/v13\/deployments\/dpl_.*/g);
        vercel([], STANDARD, [], [about('dpl_old', removed)]);
        for (const answer of [
          CLOSED,
          '401||',
          '404||DEPLOYMENT_NOT_FOUND',
          '410||DEPLOYMENT_DELETED',
        ]) {
          rmSync(calls, { force: true });
          curl({ 'older.vercel.app': CLOSED, 'branch.vercel.app': answer });
          expect(check(), answer).toMatch(/^0 YES: /);
          expect(asked(), answer).toBeNull();
        }
        curl({ 'older.vercel.app': CLOSED, 'branch.vercel.app': GONE });
        expect(check()).toMatch(/^0 YES: /);
        expect(asked()).toEqual(['/v13/deployments/dpl_old --raw']);
      });
    });

    describe('an answer of another shape', () => {
      const NEW = 'new.vercel.app';
      const row = { uid: 'dpl_new', url: NEW, readyState: 'READY' };

      it.each([[['ERROR']], [['BUILDING']], ['SOMETHING_NEW'], [undefined], [7]])(
        'says no when the state of a deployment is %j',
        (readyState) => {
          curl({ 'older.vercel.app': CLOSED, [NEW]: CLOSED });
          vercel([{ ...row, readyState }]);
          expect(check()).toBe(`1 NO: a deployment is not finished: ${NEW}`);
        }
      );

      it('says no when a host is no text', () => {
        // Such a host is not found among the domains of the project, which the protection leaves open.
        curl({ 'older.vercel.app': CLOSED, [NEW]: '401||' });
        vercel([{ ...row, url: [NEW] }], STANDARD, [NEW]);
        expect.soft(check(), 'deployment').toBe(UNKNOWN);
        const list = page('aliases', [...aliases, { alias: [NEW], deploymentId: 'dpl_old' }]);
        vercel([], STANDARD, [NEW], [['/v4/aliases', list]]);
        expect.soft(check(), 'alias').toBe(UNKNOWN);
      });

      it.each([true, 1, {}, [[]], ' ', '\t', 'x', 'clickmoji-shop.vercel.app'])(
        'asks an alias with the redirect %j like any other',
        (redirect) => {
          const alias = { alias: NEW, deploymentId: 'dpl_old', redirect };
          vercel([], STANDARD, [], [['/v4/aliases', page('aliases', [...aliases, alias])]]);
          for (const answer of ['200||', '308|https://clickmoji-shop.vercel.app/robots.txt|']) {
            curl({ 'older.vercel.app': CLOSED, [NEW]: answer });
            expect(check(), answer).toBe(`1 NO: not known to be closed: ${NEW}`);
          }
          curl({ 'older.vercel.app': CLOSED, [NEW]: CLOSED });
          expect(check()).toMatch(/^0 YES: all 4 /);
        }
      );

      it('says no when the protection or a domain of the project is no text', () => {
        curl({ 'older.vercel.app': CLOSED, 'branch.vercel.app': '401||' });
        vercel([], { ssoProtection: { deploymentType: ['all_except_custom_domains'] } });
        expect.soft(check(), 'protection').toBe('1 NO: not known to be closed: branch.vercel.app');
        const list = page('domains', [SITE, { name: ['branch.vercel.app'] }]);
        vercel([], STANDARD, [], [['/domains', list]]);
        expect.soft(check(), 'domain').toBe(UNKNOWN);
      });

      it.each([
        { id: ['dpl_now'] },
        { id: 7 },
        { projectId: ['prj_1'] },
        { id: '' },
        { projectId: '' },
        { id: 'now' },
        { id: 'prj_1' },
        { projectId: 'dpl_1' },
        { target: null },
        { target: 'preview' },
        { target: undefined },
      ])('says no when the site itself is known as %j', (rest) => {
        curl({
          'older.vercel.app': CLOSED,
          'now.vercel.app': CLOSED,
          'clickmoji-shop.vercel.app': CLOSED,
        });
        vercel([], STANDARD, [], [['/v13/deployments/', current(rest)]]);
        expect(check()).toBe(UNKNOWN);
      });

      it.each([{}, { next: false }, { next: '' }])(
        'says no when the end of a list is told by %j',
        (pagination) => {
          curl({ 'older.vercel.app': '200||' });
          const list = page('deployments', [now, old], null, { next: undefined, ...pagination });
          vercel([], STANDARD, [], [['/v7/deployments', list]]);
          expect(check()).toBe(UNKNOWN);
        }
      );

      /** The answers that are read, with some of them replaced; every address is closed. */
      const read = (...replaced: [string, string][]) => {
        tool('curl', [['https://', { stdout: CLOSED, status: 0 }]]);
        vercel([], STANDARD, [], replaced);
        return check();
      };
      const OTHER = { deploymentId: 'dpl_old', alias: NEW };
      const D = '/v7/deployments';
      const A = '/v4/aliases';
      const M = '/domains';

      it('is the only cause of the no in the cases below', () => {
        expect(read()).toMatch(/^0 YES: all 3 /);
        const lists: [string, string][] = [
          [D, page('deployments', [now, old, row])],
          [A, page('aliases', [...aliases, OTHER])],
          [M, page('domains', [SITE, { name: NEW }])],
        ];
        expect(read(...lists)).toMatch(/^0 YES: all 4 /);
      });

      it.each<[string, ...[string, string][]]>([
        ['deployments: more rows are counted', [D, page('deployments', [now], null, { count: 2 })]],
        ['aliases: more rows are counted', [A, page('aliases', aliases, null, { count: 3 })]],
        ['domains: more rows are counted', [M, page('domains', [SITE], null, { count: 2 })]],
        ['rows are not counted', [D, page('deployments', [now], null, { count: undefined })]],
        ['the count is a text', [D, page('deployments', [now], null, { count: '1' })]],
        [
          'the pages go up',
          ['until=8', page('deployments', [older])],
          ['until=7', page('deployments', [row], 8)],
        ],
        ['a page comes twice', ['until=7', page('deployments', [now, old])]],
        [
          'the next page is a text',
          ['until=7', page('deployments', [older])],
          [D, page('deployments', [now, old], '7')],
        ],
        ['the site is listed at another address', [D, page('deployments', [{ ...now, url: NEW }])]],
        [
          'the site is listed as failed',
          [D, page('deployments', [{ ...now, readyState: 'ERROR' }])],
        ],
        [
          'an error stands beside the list',
          [A, page('aliases', aliases).replace('{', '{"error":{},')],
        ],
        ['there is no deployment', [D, page('deployments', [])]],
        ['the deployment of the site is not listed', [D, page('deployments', [old])]],
        ['there is no alias', [A, page('aliases', [])]],
        ['the alias of the site is not listed', [A, page('aliases', [aliases[1]])]],
        ['the site has another deployment', [A, page('aliases', [{ ...OTHER, alias: SITE.name }])]],
        ['there is no domain', [M, page('domains', [])]],
        ['the domain of the site is not listed', [M, page('domains', [{ name: NEW }])]],
        ['the project has another id', ['/v9/projects/prj_1 ', project({ id: 'prj_2' })]],
        ['the project has no id', ['/v9/projects/prj_1 ', project({ id: undefined })]],
        ['a deployment has two ids', [D, page('deployments', [now, { ...row, id: 'dpl_x' }])]],
        [
          'an alias has two deployments',
          [A, page('aliases', [...aliases, { ...OTHER, deployment: { id: 'dpl_now' } }])],
        ],
        ...[{ projectId: 'prj_2' }, { projectId: undefined }].flatMap(
          (its): [string, [string, string]][] => [
            [
              `a deployment has ${JSON.stringify(its)}`,
              [D, page('deployments', [now, { ...row, ...its }])],
            ],
            [
              `an alias has ${JSON.stringify(its)}`,
              [A, page('aliases', [...aliases, { ...OTHER, ...its }])],
            ],
            [
              `a domain has ${JSON.stringify(its)}`,
              [M, page('domains', [SITE, { name: NEW, ...its }])],
            ],
          ]
        ),
        ...[null, 'x', 7, []].flatMap((its): [string, [string, string]][] => [
          [`a deployment is ${JSON.stringify(its)}`, [D, page('deployments', [now, its])]],
          [`an alias is ${JSON.stringify(its)}`, [A, page('aliases', [...aliases, its])]],
          [`a domain is ${JSON.stringify(its)}`, [M, page('domains', [SITE, its])]],
        ]),
        ...['New.vercel.app', 'new.vercel.app.', 'new', ' new.vercel.app', '*.vercel.app'].flatMap(
          (its): [string, [string, string]][] => [
            [`a deployment is at «${its}»`, [D, page('deployments', [now, { ...row, url: its }])]],
            [`an alias is «${its}»`, [A, page('aliases', [...aliases, { ...OTHER, alias: its }])]],
            [`a domain is «${its}»`, [M, page('domains', [SITE, { name: its }])]],
          ]
        ),
      ])('says no when %s', (_, ...replaced) => {
        expect(read(...replaced)).toBe(UNKNOWN);
      });

      it('says no when a page repeats without an end', { timeout: 30_000 }, () => {
        expect(read(['until=7', page('deployments', [older], 7)])).toBe(UNKNOWN);
      });

      it.each([
        ['ERROR', 'READY'],
        ['READY', 'ERROR'],
        ['READY', 'BUILDING'],
        ['READY', undefined],
        [undefined, 'READY'],
        [undefined, undefined],
      ])('says no when a deployment is %s and %s', (readyState, state) => {
        const list = page('deployments', [now, { ...row, readyState, state }]);
        expect(read([D, list])).toBe(`1 NO: a deployment is not finished: ${NEW}`);
      });
    });

    it('says no for a deployment that is being built and for an unknown answer', () => {
      curl();
      vercel([{ uid: 'dpl_new', url: 'new.vercel.app', readyState: 'BUILDING' }]);
      expect(check()).toBe('1 NO: a deployment is not finished: new.vercel.app');
      vercel();
      tool('curl', []);
      expect(check()).toBe('1 NO: the deployments are unknown');
      for (const answers of [
        [],
        [['/v13/', '{}']],
        [['/v13/', current()]],
        [
          ['/v13/', current()],
          ['/v7/', '{"error":{}}'],
        ],
        [
          ['/v13/', current()],
          ['/v7/', page('deployments', [now])],
          ['/v4/', page('aliases', [])],
          ['/v9/projects/prj_1', '<html>'],
        ],
      ] as [string, string][][]) {
        tool('vercel', answers);
        expect(check()).toBe('1 NO: the deployments are unknown');
      }
    });
  });

  // The migrations that wait on `master` belong to other tasks; the curator starts them apart.
  it('are followed by no step that migrates the database', () => {
    const section = OPS.split('## Own variants: the switch and the rollback (AGE-1980)')[1];
    expect(section.split('\n## ')[0]).not.toMatch(
      /migrate(:| )deploy|migrate-production|workflow/i
    );
  });

  it('give the count the time of the drain and not the present one', () => {
    const counts = OPS.match(/check:own-variants -- --drained-at .*/g);
    expect(counts).toHaveLength(2);
    for (const count of counts!) expect(count).toMatch(/--drained-at <time[^>]*>$/);
  });

  describe('3: the checkouts and the tools', () => {
    const ps = (...running: string[]) =>
      // Without `ww` a line is cut at the width of the terminal, and the name of a tool with it.
      tool('ps', [['-axww -o command=', ['/sbin/launchd', ...running].join('\n')]]);

    it('says yes for a clean checkout with the merge and no running tool', () => {
      ps('node scripts/backup/run.mjs', 'vim docs/ops.md');
      expect(ask(3)).toBe(
        `0 YES: on this computer the named checkouts contain ${merge} and no known catalogue tool was seen`
      );
    });

    it('says no while a tool runs or when the programs are unknown', () => {
      for (const running of [
        'node /x/node_modules/.bin/tsx scripts/catalog-cleanup.ts --apply',
        'node --import tsx scripts/db-transfer.ts import-to-local',
        'bash scripts/emoji-rebuild-all.sh',
        'node /x/node_modules/.bin/tsx prisma/seed.ts',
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
