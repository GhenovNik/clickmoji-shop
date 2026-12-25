// AC-7 of AGE-2097: the three commands of docs/ops.md that stand before switching the family lists on
// are taken from the text and run as they are. Each says yes on sound invented data, and no when its
// condition is false or unknown. `gh` and `vercel` are stand-ins; git and the backup are real. What
// makes check-protected.mjs refuse is in cli.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EXIT } from '../constants.mjs';
import {
  envFor,
  listCopies,
  makeProjectRepo,
  makeSandbox,
  runCli,
  syntheticDatabase,
} from './helpers.mjs';

const OPS = readFileSync(new URL('../../../docs/ops.md', import.meta.url), 'utf8');
function command(number) {
  const start = `\`\`\`sh\n# family condition ${number}\n`;
  assert.equal(OPS.split(start).length, 2, `command ${number} is there once`);
  return OPS.split(start)[1].split('\n```')[0];
}

let sandbox;
let home;
let repo;
let bin;
let merge;

const git = (...args) => {
  const result = spawnSync(
    'git',
    ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', ...args],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
function tool(name, body) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
// gh: the merge commit of the PR, and how the deployed commit stands to it.
const gh = ({ commit = merge, status = 'ahead', fails = '' } = {}) =>
  tool(
    'gh',
    `case "$1" in
      ${fails || 'nothing'}) exit 1 ;;
      pr) echo '${commit}' ;;
      api) echo '${status}' ;;
    esac`
  );
const DEPLOYED = 'd'.repeat(40);
const deployment = (rest = {}) => ({
  readyState: 'READY',
  target: 'production',
  meta: { githubCommitSha: DEPLOYED },
  env: ['SECRET_NAME'],
  ...rest,
});
const vercel = (text) => tool('vercel', `cat <<'END'\n${text}\nEND`);

function ask(number) {
  const result = spawnSync('/bin/bash', ['-c', command(number)], {
    env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
    encoding: 'utf8',
  });
  return { code: result.status, out: result.stdout.trim() };
}
function assertNo(number, what) {
  const { code, out } = ask(number);
  assert.notEqual(code, 0, what);
  assert.match(out, number === 3 ? /^NOT PROTECTED: / : /^NO: /, what);
}

before(() => {
  sandbox = makeSandbox();
  home = path.join(sandbox.root, 'home');
  bin = path.join(sandbox.root, 'bin');
  mkdirSync(bin);
  ({ repo } = makeProjectRepo(path.join(home, 'Projects', 'clickmoji-shop')));
  merge = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'later');
});
after(() => sandbox.cleanup());

describe('the conditions for switching the family lists on (AC-7)', () => {
  it('1: the deployed site contains the merge', () => {
    vercel(JSON.stringify(deployment()));
    for (const status of ['ahead', 'identical']) {
      gh({ status });
      const { code, out } = ask(1);
      assert.equal(code, 0, out);
      assert.equal(out, `YES: the site runs ${DEPLOYED}, which contains ${merge}`);
    }
    for (const [what, answers] of [
      ['an older commit', { status: 'behind' }],
      ['another branch', { status: 'diverged' }],
      ['no answer of the comparison', { status: '' }],
      ['the comparison fails', { fails: 'api' }],
      ['the PR is not merged', { commit: '' }],
      ['gh fails', { fails: 'pr' }],
    ]) {
      gh(answers);
      assertNo(1, what);
    }
    gh();
    for (const [what, text] of [
      ['no answer', ''],
      ['not JSON', 'Error: not found'],
      ['not ready', JSON.stringify(deployment({ readyState: 'ERROR' }))],
      ['a Preview', JSON.stringify(deployment({ target: null }))],
      ['no commit', JSON.stringify(deployment({ meta: {} }))],
    ]) {
      vercel(text);
      assertNo(1, what);
    }
    tool('vercel', 'exit 1');
    assertNo(1, 'vercel fails');
  });

  it('2: the checkout contains the merge and has no local change', () => {
    gh();
    const yes = () => {
      const { code, out } = ask(2);
      assert.equal(code, 0, out);
      assert.match(out, /^YES: /);
    };
    yes();
    const file = path.join(repo, 'scripts', 'backup', 'pipeline.mjs');
    const source = readFileSync(file, 'utf8');
    writeFileSync(file, `${source}// changed\n`);
    assertNo(2, 'a changed file');
    git('add', 'scripts/backup/pipeline.mjs');
    assertNo(2, 'a staged change');
    writeFileSync(file, source);
    git('add', 'scripts/backup/pipeline.mjs');
    const extra = path.join(repo, 'scripts', 'backup', 'more.mjs');
    writeFileSync(extra, '');
    assertNo(2, 'a new file');
    rmSync(extra);
    yes();

    for (const [what, answers] of [
      ['another commit', { commit: 'a'.repeat(40) }],
      ['the PR is not merged', { commit: '' }],
      ['gh fails', { fails: 'pr' }],
    ]) {
      gh(answers);
      assertNo(2, what);
    }
    gh({ commit: git('rev-parse', 'HEAD') });
    git('checkout', '-q', '--detach', merge);
    assertNo(2, 'a checkout before the merge');
    git('checkout', '-q', '-');
    yes();
  });

  it('3: only the first protected copy makes the answer yes', async () => {
    const logs = path.join(home, 'Library', 'Logs', 'clickmoji-backup');
    mkdirSync(logs, { recursive: true });
    mkdirSync(path.join(repo, 'backups'));
    assertNo(3, 'no copy');
    const backupDir = path.join(repo, 'backups');
    const env = envFor({ ...sandbox, backupDir }, syntheticDatabase(), {
      BACKUP_ENCRYPT: '0',
      BACKUP_STATUS_FILE: path.join(logs, 'status.tsv'),
    });
    const cli = path.join(repo, 'scripts', 'backup', 'cli.mjs');
    const refused = { FAKE_FAMILIES: JSON.stringify({ families: [{ id: 'f', members: 1 }] }) };
    assert.equal((await runCli({ ...env, ...refused }, [], { cli })).code, EXIT.failed);
    assertNo(3, 'the start was refused');
    assert.equal((await runCli(env, [], { cli })).code, EXIT.ok);
    const [name] = listCopies(backupDir);
    const { code, out } = ask(3);
    assert.equal(code, 0, out);
    assert.equal(out, `PROTECTED: ${name}; копий проверено: 1, с отметкой: 1`);
  });
});
