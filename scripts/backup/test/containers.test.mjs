// A test removes only the container that `docker run -d` has said that it made (containers.mjs), also when the
// server of real-postgres.mjs does not get that far. Docker is a stand-in: nothing real is started.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { startContainer } from './containers.mjs';
import { startPostgres } from './real-postgres.mjs';

const ID = 'a1'.repeat(32);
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

// Each command answers with success and nothing, unless `answers` has shell code for it.
function docker(answers = {}) {
  const cases = Object.entries({ run: `echo ${ID}`, port: 'echo 127.0.0.1:1', ...answers });
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*" | head -1 >> '${log}'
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
    docker({ rm: `echo 'no answer' >&2; exit 1` });
    const { remove } = startContainer('its-name', ['image'], { bin });
    const left = new RegExp(`the container ${ID} named its-name was not removed: no answer`);
    assert.throws(remove, left);
    docker();
    remove();
    assert.equal(removals().length, 2);
    docker({ port: `echo 'no port' >&2; exit 1`, rm: `echo 'no answer' >&2; exit 1` });
    await assert.rejects(
      startPostgres({ bin }),
      /docker port: no port[^]*was not removed: no answer/
    );
  });
});
