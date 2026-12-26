// The backup removes a container, and with it its data, only when the label of that id holds the number that
// the run has written into the ledger before it asked for the container (ownership.mjs). Fake docker.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EXIT, LEDGER_NAME, MESSAGES } from '../constants.mjs';
import { DockerRunner } from '../docker.mjs';
import { Ledger } from '../ledger.mjs';
import {
  containersLeft,
  envFor,
  FAKE_DOCKER,
  listCopies,
  makeSandbox,
  readDockerLog,
  readStatus,
  runWithFake,
  syntheticDatabase,
  volumesLeft,
} from './helpers.mjs';

const NAME = 'clickmoji-backup-dump-0123456789ab';
const OTHER = 'clickmoji-backup-verify-ba9876543210';
const NUMBER = '0f'.repeat(16);
const ID = 'a1'.repeat(32);
const LABEL = (number) => ['--label', `clickmoji.owner=${number}`];

let sandbox;
let db;
beforeEach(() => {
  sandbox = makeSandbox();
  db = syntheticDatabase();
});
afterEach(() => {
  assert.deepEqual(volumesLeft(sandbox), [], 'no removal left a volume');
  sandbox.cleanup();
});

const ledgerFile = () => path.join(sandbox.backupDir, LEDGER_NAME);
const ledger = () =>
  existsSync(ledgerFile()) ? JSON.parse(readFileSync(ledgerFile(), 'utf8')) : null;
// What an earlier run left in the ledger: { name: [state, number] }, no number for an older one.
function record(entries) {
  const names = Object.keys(entries);
  const part = (i) =>
    Object.fromEntries(names.filter((n) => entries[n][i]).map((n) => [n, entries[n][i]]));
  mkdirSync(sandbox.backupDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    ledgerFile(),
    JSON.stringify({ containers: names, states: part(0), numbers: part(1) })
  );
}
const place = (name) => path.join(sandbox.dockerState, 'containers', name);
// A container that is there. `label` is read back in place of the one it is found by.
function container(name, { id = ID, number, label }) {
  mkdirSync(path.dirname(place(name)), { recursive: true });
  const argv = ['create', ...(number ? LABEL(number) : []), '--name', name];
  writeFileSync(place(name), JSON.stringify({ id, argv, label }));
}
const calls = (command) =>
  readDockerLog(sandbox)
    .map(({ argv, target }) => ({ argv, target }))
    .filter(({ argv }) => argv[0] === command);
const removed = () => calls('rm').map(({ argv }) => argv);
const statusDetail = () => readStatus(sandbox).trim().split('\n').at(-1).split('\t')[2];

// The run stopped before any container of its own, removed nothing and named what stays.
async function staysAndIsNamed(entries, named, extra) {
  record(entries);
  const before = ledger();
  const there = containersLeft(sandbox);
  const result = await runWithFake(sandbox, db, extra);
  assert.equal(result.key, 'containers');
  assert.equal(result.exit, EXIT.failed);
  assert.equal(statusDetail(), `${MESSAGES.containers}: ${named}`);
  assert.equal(result.detail, statusDetail());
  assert.deepEqual(removed(), [], 'nothing is removed');
  assert.deepEqual(calls('create'), [], 'nothing is started');
  assert.deepEqual(containersLeft(sandbox), there);
  assert.deepEqual(ledger().containers, before.containers, 'every entry stays');
  assert.deepEqual(listCopies(sandbox.backupDir), []);
}

describe('a container of a run', () => {
  it('has a number of its own in its label and in the ledger, is started and removed by its id', async () => {
    const result = await runWithFake(sandbox, db, {
      FAKE_DOCKER_MODE: 'cleanup-hang',
      BACKUP_DOCKER_TIMEOUT_MS: '3000',
    });
    // The fake cleanup leaves a directory that the host cannot remove.
    for (const dir of readdirSync(sandbox.tmp))
      chmodSync(path.join(sandbox.tmp, dir, 'out', 'restored'), 0o755);
    assert.equal(result.key, 'cleanup');
    const created = readDockerLog(sandbox).filter(({ argv }) => argv[0] === 'create');
    assert.equal(created.length, 4, 'dump, verify, encrypt and the cleanup fallback');
    const labels = created.map(({ argv }) => argv.slice(1, 3).join(' '));
    for (const label of labels) assert.match(label, /^--label clickmoji\.owner=[0-9a-f]{32}$/);
    assert.equal(new Set(labels).size, 4);
    assert.ok(
      created.every(({ ledgerHas }) => ledgerHas),
      'the name and the number are recorded first'
    );
    for (const { argv } of calls('start')) assert.match(argv.at(-1), /^[0-9a-f]{64}$/);
    // The fallback did not end by itself.
    const [gone, ...more] = calls('rm');
    assert.deepEqual(more, []);
    assert.match(gone.argv.join(' '), /^rm -f -v [0-9a-f]{64}$/);
    assert.match(gone.target, /^clickmoji-backup-cleanup-/);
    assert.equal(ledger(), null);
  });

  for (const [what, answer] of [
    ['whose answer was lost', 'lost'],
    ['whose answer is no id', 'garbled'],
  ]) {
    it(`${what} is never started; it is found by its number and removed once, by its id`, async () => {
      const result = await runWithFake(sandbox, db, { FAKE_DOCKER_CREATE: answer });
      assert.equal(result.key, 'dump');
      assert.deepEqual(calls('start'), []);
      const [, , label] = calls('create')[0].argv;
      const search = calls('ps')[0].argv;
      assert.equal(search[search.indexOf('--filter') + 1], `label=${label}`);
      assert.equal(removed().length, 1);
      assert.match(removed()[0].join(' '), /^rm -f -v [0-9a-f]{64}$/);
      assert.deepEqual(containersLeft(sandbox), []);
      assert.equal(ledger(), null, 'proven gone');
    });
  }

  it('whose name is taken by somebody else: theirs stays and is named, also by the next run', async () => {
    const result = await runWithFake(sandbox, db, { FAKE_DOCKER_CREATE: 'taken' });
    assert.equal(result.key, 'containers');
    const [name] = containersLeft(sandbox);
    const named = `${MESSAGES.containers}: ${name} (не доказано, что он наш)`;
    assert.equal(statusDetail(), named);
    assert.equal(ledger().states[name], 'pending', 'it is no sign of the container of the run');
    assert.equal((await runWithFake(sandbox, db)).key, 'containers');
    assert.equal(statusDetail(), named);
    // Nor is its end the absence of ours, whose create has never been answered.
    rmSync(place(name));
    assert.equal((await runWithFake(sandbox, db)).key, 'containers');
    assert.equal(
      statusDetail(),
      `${MESSAGES.containers}: ${name} (создание без ответа, контейнера пока нет)`
    );
    assert.deepEqual(removed(), []);
    assert.equal(calls('create').length, 1);
  });
});

describe('a container that an earlier run has recorded', () => {
  const foreign = `${NAME} (не доказано, что он наш)`;

  it('is removed by its id when the label of that id holds the recorded number', async () => {
    record({ [NAME]: ['pending', NUMBER] });
    container(NAME, { number: NUMBER });
    assert.equal((await runWithFake(sandbox, db)).ok, true);
    assert.deepEqual(removed(), [['rm', '-f', '-v', ID]]);
    assert.equal(ledger(), null);
  });

  for (const [what, its] of [
    ['has the name and no label', {}],
    ['has the name and another number', { number: 'e1'.repeat(16) }],
    [
      'has the number in the search and another one when it is read',
      { number: NUMBER, label: 'x' },
    ],
    ['has the number in the search and none when it is read', { number: NUMBER, label: '' }],
  ]) {
    it(`stays when it ${what}`, async () => {
      container(NAME, its);
      await staysAndIsNamed({ [NAME]: ['exists', NUMBER] }, foreign);
    });
  }

  it('stays when more than one has the number', async () => {
    container(NAME, { number: NUMBER });
    container('copy', { number: NUMBER, id: 'b2'.repeat(32) });
    await staysAndIsNamed({ [NAME]: ['exists', NUMBER] }, foreign);
  });

  it('is proven gone once the one that had taken its name is gone', async () => {
    container(NAME, {});
    await staysAndIsNamed({ [NAME]: ['exists', NUMBER] }, foreign);
    rmSync(place(NAME));
    assert.equal((await runWithFake(sandbox, db)).ok, true);
    assert.equal(ledger(), null);
    assert.deepEqual(removed(), []);
  });

  for (const [what, extra] of [
    ['the search has no answer', { FAKE_DOCKER_PS: 'fail' }],
    ['the search answers with something else', { FAKE_DOCKER_PS: 'garbled' }],
    ['the label cannot be read', { FAKE_DOCKER_HANG: 'inspect', BACKUP_DOCKER_TIMEOUT_MS: '1000' }],
  ]) {
    it(`stays when ${what}`, async () => {
      container(NAME, { number: NUMBER });
      await staysAndIsNamed(
        { [NAME]: ['exists', NUMBER] },
        `${NAME} (нет ясного ответа docker)`,
        extra
      );
    });
  }

  it('stays recorded and is named when its removal fails', async () => {
    record({ [NAME]: ['exists', NUMBER] });
    container(NAME, { number: NUMBER });
    assert.equal((await runWithFake(sandbox, db, { FAKE_DOCKER_RM: 'fail' })).key, 'containers');
    assert.equal(statusDetail(), `${MESSAGES.containers}: ${NAME} (удаление не подтверждено)`);
    assert.deepEqual(ledger().containers, [NAME]);
    assert.equal(ledger().numbers[NAME], NUMBER);
    assert.deepEqual(calls('create'), []);
  });

  it('is proven gone when only the answer to its removal was lost', async () => {
    record({ [NAME]: ['exists', NUMBER] });
    container(NAME, { number: NUMBER });
    assert.equal((await runWithFake(sandbox, db, { FAKE_DOCKER_RM: 'lost' })).ok, true);
    assert.equal(removed().length, 1);
    assert.equal(ledger(), null);
  });

  it('every one that stays is named, and one that is proven ours is removed all the same', async () => {
    record({
      [NAME]: ['exists', NUMBER],
      [OTHER]: ['exists'],
      'clickmoji-backup-encrypt-0123456789ab': ['exists', 'c3'.repeat(16)],
    });
    container(NAME, {});
    container(OTHER, { id: 'b2'.repeat(32) });
    container('clickmoji-backup-encrypt-0123456789ab', {
      id: 'c3'.repeat(32),
      number: 'c3'.repeat(16),
    });
    assert.equal((await runWithFake(sandbox, db)).key, 'containers');
    assert.equal(
      statusDetail(),
      `${MESSAGES.containers}: ${foreign}, ${OTHER} (старая запись без номера)`
    );
    assert.deepEqual(removed(), [['rm', '-f', '-v', 'c3'.repeat(32)]]);
    assert.deepEqual(ledger().containers, [NAME, OTHER]);
  });
});

it('a name that a stop has cleared meanwhile is cleared for the end of its step too', async () => {
  record({ [NAME]: ['exists', NUMBER] });
  container(NAME, { number: NUMBER });
  const recorded = new Ledger(sandbox.backupDir);
  const runner = new DockerRunner({ bin: FAKE_DOCKER, containerEnv: {}, env: envFor(sandbox, db) });
  runner.bindLedger(recorded);
  const [entry] = recorded.entries();
  // The second one has begun to look when the first one clears the name.
  let second = null;
  const remove = recorded.remove.bind(recorded);
  recorded.remove = (name) => {
    second ??= runner.reconcileRecorded(entry);
    remove(name);
  };
  assert.equal(await runner.reconcileRecorded(entry), true);
  assert.equal(await second, true);
  assert.equal(ledger(), null);
  assert.equal(runner.leftBehind(), '');
});

describe('an entry of an older ledger, which has no number', () => {
  const named = `${NAME} (старая запись без номера)`;

  for (const state of ['pending', 'exists']) {
    it(`${state}: its container is never removed; the entry is cleared once it is gone`, async () => {
      container(NAME, {});
      await staysAndIsNamed({ [NAME]: [state] }, named);
      rmSync(place(NAME));
      assert.equal((await runWithFake(sandbox, db)).ok, true);
      assert.equal(ledger(), null);
      assert.deepEqual(removed(), []);
    });
  }

  it('its container stays also when it has a label of somebody', async () => {
    container(NAME, { number: NUMBER });
    await staysAndIsNamed({ [NAME]: ['exists'] }, named);
  });

  it('pending and never seen: an empty listing does not clear it', async () => {
    await staysAndIsNamed(
      { [NAME]: ['pending'] },
      `${NAME} (создание без ответа, контейнера пока нет)`
    );
  });
});
