// A test removes only the container that is proven to be the one it made (containers.mjs), also when the
// server of real-postgres.mjs or of scripts/lib/disposable-postgres.ts does not get that far. Docker is a
// stand-in: nothing real is started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeByNumber, startContainer } from './containers.mjs';
import { startPostgres } from './real-postgres.mjs';

const ID = 'a1'.repeat(32);
const TSX = fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url));
const DISPOSABLE = new URL('../../lib/disposable-postgres.ts', import.meta.url).href;
let root;
let bin;
let log;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'clickmoji-containers-'));
  bin = path.join(root, 'docker');
  log = path.join(root, 'log');
  writeFileSync(log, '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Each command answers with success and nothing, unless `answers` has shell code for it. The number in the
// label of the run is in $number from then on, and the label is read back with it.
function docker(answers = {}) {
  const cases = Object.entries({
    run: `echo ${ID}`,
    inspect: `echo "${ID} $number"`,
    port: 'echo 127.0.0.1:1',
    ...answers,
  });
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*" | head -1 >> '${log}'
for arg; do case "$arg" in clickmoji.owner=*) echo "\${arg#*=}" > '${root}/number' ;; esac; done
number=$(cat '${root}/number' 2>/dev/null)
case "$1" in
${cases.map(([command, code]) => `  ${command}) ${code} ;;`).join('\n')}
esac
`,
    { mode: 0o755 }
  );
}
const removals = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter((call) => /^(rm|kill|stop|container) /.test(call));

const searches = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter((call) => /^ps .*--filter label=clickmoji\.owner=[0-9a-f]{32} /.test(call));

const REFUSED = [
  ['the name is in use', `echo 'Conflict. The container name is already in use' >&2; exit 125`],
  ['the name is in use and an id is printed', `echo ${ID}; exit 125`],
  ['the answer is lost', 'exit 0'],
  ['the answer is cut', `echo ${ID.slice(0, 12)}`],
  ['the answer has more than an id', `echo pulling; echo ${ID}`],
  ['the client is killed', 'kill -9 $$'],
];

describe('the container of a test', () => {
  for (const [what, run] of REFUSED) {
    it(`when ${what}: nothing is removed, and the name is told`, async () => {
      docker({ run });
      assert.throws(() => startContainer('its-name', ['image'], { bin }), {
        message: /did not prove .*nothing was removed, and one named its-name may be left/,
      });
      await assert.rejects(startPostgres({ bin }), {
        message:
          /nothing was removed, and one named clickmoji-backup-itest-[0-9a-f]{8} may be left/,
      });
      assert.deepEqual(removals(), []);
    });
  }

  it('when docker is not there: nothing is removed', () => {
    assert.throws(() => startContainer('its-name', ['image'], { bin: path.join(root, 'none') }), {
      message: /its-name may be left: .*ENOENT/,
    });
  });

  it('when the image is not built: nothing is started or removed', async () => {
    docker({ build: `echo 'no image' >&2; exit 1` });
    await assert.rejects(startPostgres({ bin }), /docker build: no image/);
    assert.deepEqual(removals(), []);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /^run /m);
  });

  it('a failure after the start removes it once, by its id', async () => {
    docker({ port: `echo 'no port' >&2; exit 1` });
    await assert.rejects(startPostgres({ bin }), /docker port: no port/);
    assert.deepEqual(removals(), [`rm -f -v ${ID}`]);
  });

  it('is used and removed by its id, once', async () => {
    docker();
    const server = await startPostgres({ bin });
    assert.equal(server.name, ID);
    assert.deepEqual(removals(), []);
    server.remove();
    server.remove();
    assert.deepEqual(removals(), [`rm -f -v ${ID}`]);
    const calls = readFileSync(log, 'utf8').split('\n');
    assert.ok(calls.some((call) => call.startsWith(`exec -i ${ID} psql`)));
    assert.equal(calls.filter((call) => /clickmoji-backup-itest-/.test(call)).length, 1, 'the run');
  });

  it('a removal that failed is reported, beside the first error too, and may be tried again', async () => {
    docker({ rm: `echo 'no answer' >&2; exit 1`, ps: `echo ${ID}` });
    const { remove } = startContainer('its-name', ['image'], { bin });
    const left = new RegExp(`the container ${ID} named its-name was not removed: no answer`);
    assert.throws(remove, left);
    docker();
    remove();
    assert.equal(removals().length, 2);
    docker({
      port: `echo 'no port' >&2; exit 1`,
      rm: `echo 'no answer' >&2; exit 1`,
      ps: 'exit 1',
    });
    await assert.rejects(
      startPostgres({ bin }),
      /docker port: no port[^]*was not removed: no answer/
    );
  });

  it('has a number of its own in its label', () => {
    docker();
    const numbers = [1, 2].map(() => startContainer('its-name', ['image'], { bin }).number);
    assert.notEqual(numbers[0], numbers[1]);
    const runs = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(
      runs,
      numbers.map((n) => `run -d --rm --name its-name --label clickmoji.owner=${n} image`)
    );
  });

  it('made without an answer, and seen late: found by its number and removed once, by its id', () => {
    const late = `[ -e '${root}/asked' ] && echo ${ID}; touch '${root}/asked'`;
    docker({ run: `echo 'lost' >&2; exit 1`, ps: late });
    assert.throws(() => startContainer('its-name', ['image'], { bin }), {
      message: /did not prove .*the one that it made, named its-name, was removed: lost/,
    });
    assert.equal(searches().length, 2);
    assert.deepEqual(removals(), [`rm -f -v ${ID}`]);
  });

  const other = 'b2'.repeat(32);
  for (const [what, answers, told] of [
    ['two have its number', { ps: `echo ${ID}; echo ${other}` }, /2 containers have the label/],
    ['the search has no answer', { ps: 'exit 1' }, /docker did not say/],
    ['the search answers with something else', { ps: 'echo warning' }, /docker did not say/],
    [
      'the label that is read is another',
      { ps: `echo ${ID}`, inspect: `echo ${ID} x` },
      /not proven ours/,
    ],
    [
      'the label that is read is none',
      { ps: `echo ${ID}`, inspect: `echo ${ID}` },
      /not proven ours/,
    ],
    ['the label cannot be read', { ps: `echo ${ID}`, inspect: 'exit 1' }, /was not removed/],
  ]) {
    it(`made without an answer, when ${what}: nothing is removed, and the name is told`, () => {
      docker({ run: 'exit 1', ...answers });
      assert.throws(
        () => startContainer('its-name', ['image'], { bin }),
        ({ message }) => /one named its-name may be left/.test(message) && told.test(message)
      );
      assert.deepEqual(removals(), []);
    });
  }

  for (const [what, inspect] of [
    ['another number', `echo ${ID} ${'0f'.repeat(16)}`],
    ['no number', `echo "${ID} "`],
    ['another id', `echo "${other} $number"`],
  ]) {
    it(`is not removed when its label is read with ${what}`, () => {
      docker();
      const { remove } = startContainer('its-name', ['image'], { bin });
      docker({ inspect });
      assert.throws(remove, /its-name was not removed: it is not proven ours/);
      assert.deepEqual(removals(), []);
    });
  }

  it('is done when it has gone by itself, or when only the answer to its removal was lost', () => {
    docker();
    startContainer('its-name', ['image'], { bin }).remove();
    docker({ rm: 'exit 1' });
    startContainer('its-name', ['image'], { bin }).remove();
    assert.equal(removals().length, 2);
    docker({ inspect: 'exit 1' });
    startContainer('its-name', ['image'], { bin }).remove();
    assert.equal(removals().length, 2);
  });

  it('is looked for by a number that somebody has kept', () => {
    docker();
    const kept = { number: '0f'.repeat(16), name: 'its-name' };
    assert.equal(removeByNumber(kept, { bin }), false);
    docker({ ps: `echo ${ID}`, inspect: `echo ${ID} ${kept.number}` });
    assert.equal(removeByNumber(kept, { bin }), true);
    assert.deepEqual(removals(), [`rm -f -v ${ID}`]);
  });
});

// The helper of scripts/test-*-postgres.ts, in a process of its own, with `docker` found by PATH.
describe('the server of a script', () => {
  function script(work) {
    const file = path.join(root, 'script.mts');
    writeFileSync(
      file,
      `import { withDisposablePostgres } from ${JSON.stringify(DISPOSABLE)};
try {
  await withDisposablePostgres({ name: 'x', database: 'd', image: 'image' }, (url) => {
    console.log(url);
    ${work}
  });
} catch (error) {
  console.log(\`failed: \${error.message}\`);
}
`
    );
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };
    return spawnSync(process.execPath, [TSX, file], { env, encoding: 'utf8' }).stdout;
  }

  it('is used and removed by its id, never pulled', () => {
    docker();
    assert.equal(script(''), 'postgresql://postgres@127.0.0.1:1/d\n');
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.match(calls[0], /^run -d --rm --name clickmoji-x-test-\S+ --label \S+ --pull=never /);
    for (const call of calls.slice(1)) assert.match(call, new RegExp(ID));
    assert.deepEqual(removals(), [`rm -f -v ${ID}`]);
  });

  it('is removed after a failure, which is told', () => {
    docker();
    assert.match(script(`throw new Error('the test failed');`), /^failed: the test failed$/m);
    assert.deepEqual(removals(), [`rm -f -v ${ID}`]);
  });

  it('a failure and a removal that failed are both told', () => {
    docker({ rm: `echo 'no answer' >&2; exit 1`, ps: `echo ${ID}` });
    assert.match(
      script(`throw new Error('the test failed');`),
      /^failed: the test failed; .*was not removed: no answer$/m
    );
    assert.match(script(''), /^failed: the container .*was not removed: no answer$/m);
  });

  it('that did not prove its start: no work, no removal, and the name is told', () => {
    docker({ run: `echo 'the name is in use' >&2; exit 125` });
    const output = script('');
    assert.match(
      output,
      /^failed: .*one named clickmoji-x-test-\S+ may be left: the name is in use$/m
    );
    assert.doesNotMatch(output, /^postgresql/m);
    assert.deepEqual(removals(), []);
  });
});
