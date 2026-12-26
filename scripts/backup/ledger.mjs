// Recovery marker for containers. Every container name is written here, fsynced, before its
// `create` is sent, and is removed only once the daemon has been seen to hold no container of that
// name, and only from a state that makes that answer final (see DockerRunner). A run that
// is killed, or that cannot prove a container gone, leaves the name behind. Every later run takes
// the lock first and then must reconcile those names before it does anything else: while the ledger
// is not empty, no run starts a container or publishes. A ledger that cannot be read is treated the
// same way (fail closed).
//
// On disk: { "containers": [name, ...], "states": { name: state }, "numbers": { name: number } }. A name
// without a state is `pending`: the conservative reading, which is also what an older ledger (names only)
// gives. The number is the one in the label of the container (ownership.mjs). An entry of an older ledger
// has none: nothing can prove its container ours, so no run removes it.
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { LEDGER_NAME } from './constants.mjs';
import { OWNER_NUMBER } from './ownership.mjs';

const CONTAINER_NAME = /^clickmoji-backup-[a-z]+-[0-9a-f]{12}$/;
const STATES = new Set(['pending', 'exists']);
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

export class LedgerError extends Error {}

export class Ledger {
  #file;

  constructor(backupDir) {
    this.#file = path.join(backupDir, LEDGER_NAME);
  }

  // Entries recorded and not yet cleared: [{ name, state, number }], the number null when
  // there is none. Throws LedgerError when unreadable.
  entries() {
    let text;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new LedgerError('ledger unreadable');
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LedgerError('ledger unreadable');
    }
    const names = parsed?.containers;
    const states = parsed?.states ?? {};
    const numbers = parsed?.numbers ?? {};
    if (!Array.isArray(names) || !names.every((name) => CONTAINER_NAME.test(name))) {
      throw new LedgerError('ledger unreadable');
    }
    if (!isRecord(states) || !isRecord(numbers)) throw new LedgerError('ledger unreadable');
    return names.map((name) => {
      const recorded = states[name];
      const state = recorded === 'settled' ? 'pending' : (recorded ?? 'pending');
      if (!STATES.has(state)) throw new LedgerError('ledger unreadable');
      const number = numbers[name] ?? null;
      if (number !== null && !OWNER_NUMBER.test(number)) throw new LedgerError('ledger unreadable');
      return { name, state, number };
    });
  }

  // Names recorded and not yet cleared.
  list() {
    return this.entries().map((entry) => entry.name);
  }

  // Records a new name as pending, with the number of its container.
  add(name, number) {
    if (!CONTAINER_NAME.test(name)) throw new LedgerError('container name not recordable');
    if (!OWNER_NUMBER.test(number)) throw new LedgerError('container number not recordable');
    const entries = this.entries();
    if (entries.some((entry) => entry.name === name)) throw new LedgerError('name in use');
    this.#write([...entries, { name, state: 'pending', number }]);
  }

  setState(name, state) {
    if (!STATES.has(state)) throw new LedgerError('state not recordable');
    const entries = this.entries();
    if (!entries.some((entry) => entry.name === name)) throw new LedgerError('name not recorded');
    this.#write(entries.map((entry) => (entry.name === name ? { ...entry, state } : entry)));
  }

  remove(name) {
    this.#write(this.entries().filter((entry) => entry.name !== name));
  }

  // Writes the whole list durably: a temporary file is fsynced, then renamed over the ledger.
  // An empty list removes the file.
  #write(entries) {
    if (entries.length === 0) {
      rmSync(this.#file, { force: true });
      return;
    }
    const body = {
      containers: entries.map((entry) => entry.name),
      states: Object.fromEntries(entries.map((entry) => [entry.name, entry.state])),
      numbers: Object.fromEntries(
        entries.filter((entry) => entry.number).map((entry) => [entry.name, entry.number])
      ),
    };
    const temp = `${this.#file}.tmp`;
    writeFileSync(temp, JSON.stringify(body), { mode: 0o600 });
    const fd = openSync(temp, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.#file);
  }
}
